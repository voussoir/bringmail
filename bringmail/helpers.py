from __future__ import annotations

import bs4
import contextlib
import datetime
import email
import email.header
import email.headerregistry
import email.message
import email.parser
import email.policy
import email.utils
import html as html_module
import imapclient
import json
import lxml.html
import re
import ssl
import threading
import time
import typing

try:
    import certifi
except ImportError:
    certifi = None

from . import constants
from . import exceptions

from voussoirkit import stringtools
from voussoirkit import vlogging

if typing.TYPE_CHECKING:
    import _thread
    from . import offline
    from . import objects

    ImapClient = imapclient.IMAPClient | offline.OfflineClient

log = vlogging.get_logger(__name__)
vlogging.getLogger('imapclient').setLevel(vlogging.WARNING)

####################################################################################################
# TIME

def now(timestamp: bool = True) -> float | datetime.datetime:
    '''
    Return the current UTC timestamp or datetime object.
    '''
    n = datetime.datetime.now(datetime.timezone.utc)
    if timestamp:
        return n.timestamp()
    return n

def datetime_to_timestamp(value: datetime.datetime | None) -> int | None:
    '''
    Convert a datetime to an integer UTC epoch timestamp. Naive datetimes
    are treated as UTC, and None is returned for None.
    '''
    if value is None:
        return None
    if not isinstance(value, datetime.datetime):
        raise TypeError(value)
    if value.tzinfo is None:
        value = value.replace(tzinfo=datetime.timezone.utc)
    return int(value.timestamp())

def email_date_timestamp(
        message: email.message.Message,
        fallback: int | None = None,
    ) -> int | None:
    '''
    Extract the Date header as a UTC epoch integer. If the header is missing
    or unparseable, return the fallback (usually the IMAP INTERNALDATE).
    '''
    header = message.get('Date')
    if header is None:
        return fallback

    value = getattr(header, 'datetime', None)
    if value is None:
        try:
            value = email.utils.parsedate_to_datetime(str(header))
        except (TypeError, ValueError):
            return fallback

    try:
        return datetime_to_timestamp(value)
    except (OverflowError, OSError, ValueError):
        return fallback

####################################################################################################
# NORMALIZERS

def normalize_bool(value: typing.Any) -> bool:
    '''
    Normalize a bool, 0/1 integer, or truthy string to a bool.
    '''
    if isinstance(value, bool):
        return value
    if isinstance(value, int) and value in {0, 1}:
        return bool(value)
    if isinstance(value, str):
        return stringtools.truthystring(value)
    raise TypeError(value)

def normalize_int(
        value: typing.Any,
        *,
        minimum: int | None = None,
        maximum: int | None = None,
    ) -> int:
    '''
    Normalize an int, float, or numeric string to an int, enforcing optional
    minimum and maximum bounds. Floats are truncated toward zero and bool
    is rejected.
    '''
    if isinstance(value, bool):
        raise TypeError(value)
    if isinstance(value, float):
        value = int(value)
    if isinstance(value, str):
        value = int(value)
    if not isinstance(value, int):
        raise TypeError(value)
    if minimum is not None and value < minimum:
        raise ValueError(value)
    if maximum is not None and value > maximum:
        raise ValueError(value)
    return value

def normalize_string_blank_to_none(string: str | None) -> str | None:
    '''
    Strip a string and return None when nothing remains.
    '''
    if string is None:
        return None
    if not isinstance(string, str):
        raise TypeError(string)
    string = string.strip()
    if not string:
        return None
    return string

def normalize_string_not_blank(string: str) -> str:
    '''
    Strip a string and raise ValueError when nothing remains.
    '''
    if not isinstance(string, str):
        raise TypeError(string)
    string = string.strip()
    if not string:
        raise ValueError(string)
    return string

def normalize_string_strip(string: str) -> str:
    '''
    Strip leading and trailing whitespace from a string.
    '''
    if not isinstance(string, str):
        raise TypeError(string)
    return string.strip()

####################################################################################################
# HEADERS AND ADDRESSES

def header_value(message: email.message.Message, name: str) -> str | None:
    '''
    Return a message header as a string, or None when it is absent.
    '''
    value = message.get(name)
    if value is None:
        return None
    return str(value)

def _address_to_dict(address: email.headerregistry.Address) -> dict[str, str | None]:
    '''
    Convert an address object into the name/addr dictionary used in meta.
    '''
    return {
        'name': address.display_name or None,
        'addr': address.addr_spec or None,
    }

def header_addresses(
        message: email.message.Message,
        name: str,
    ) -> list[dict[str, str | None]]:
    '''
    Parse an address header into a list of name/addr dictionaries.
    '''
    header = message.get(name)
    if header is None:
        return []

    addresses = getattr(header, 'addresses', None)
    if addresses is not None:
        return [_address_to_dict(address) for address in addresses]

    try:
        pairs = email.utils.getaddresses([str(header)])
    except Exception:
        return []

    result = []
    for (display_name, address) in pairs:
        result.append({
            'name': display_name or None,
            'addr': address or None,
        })
    return result

MESSAGE_ID_RE = re.compile(r'<[^<>]+>')

def header_message_ids(value: str | None) -> list[str]:
    '''
    Extract the angle-bracketed message IDs from a header value.
    '''
    if value is None:
        return []
    return MESSAGE_ID_RE.findall(str(value))

####################################################################################################
# MIME PARTS

def iter_leaf_parts(
        message: email.message.Message,
    ) -> typing.Iterator[tuple[int, email.message.Message]]:
    '''
    Yield (part_index, part) for every non-multipart leaf in walk order.

    The index is stable for a given raw message and is used as the attachment
    identifier in URLs.
    '''
    index = 0
    for part in message.walk():
        if part.get_content_maintype() == 'multipart':
            continue
        yield (index, part)
        index += 1

def is_attachment_part(part: email.message.Message) -> bool:
    '''
    Return True when the MIME part is marked as an attachment.
    '''
    return part.get_content_disposition() == 'attachment'

def part_payload_bytes(part: email.message.Message) -> bytes:
    '''
    Return the decoded payload bytes for a MIME part, encoding a string
    payload as UTF-8 when necessary.
    '''
    payload = part.get_payload(decode=True)
    if payload is not None:
        return payload
    payload = part.get_payload(decode=False)
    if isinstance(payload, str):
        return payload.encode('utf-8', 'replace')
    return b''

def part_text(part: email.message.Message) -> str:
    '''
    Decode a text part using its declared charset. Unknown charsets fall back
    to UTF-8 with replacement rather than raising LookupError.
    '''
    try:
        return part.get_content()
    except Exception:
        data = part_payload_bytes(part)
        charset = part.get_content_charset() or 'utf-8'
        try:
            return data.decode(charset, 'replace')
        except LookupError:
            return data.decode('utf-8', 'replace')

def find_text_part(
        message: email.message.Message,
        subtype: str,
    ) -> email.message.Message | None:
    '''
    Return the first non-attachment text/<subtype> leaf part, or None.
    '''
    for part in message.walk():
        if part.get_content_maintype() == 'multipart':
            continue
        if is_attachment_part(part):
            continue
        if part.get_content_type() == f'text/{subtype}':
            return part
    return None

def content_id_of(part: email.message.Message) -> str | None:
    '''
    Return the Content-ID without surrounding angle brackets, or None.
    '''
    value = part.get('Content-ID')
    if value is None:
        return None
    value = str(value).strip()
    value = value.strip('<>').strip()
    return value or None

def _pixel_dimension(value: typing.Any) -> int | None:
    '''
    Parse a leading integer from an HTML width or height attribute.
    '''
    if value is None:
        return None
    match = re.match(r'\s*(\d+)', str(value))
    if match is None:
        return None
    return int(match.group(1))

def _style_declarations(style: str) -> dict[str, str]:
    '''
    Parse an inline style attribute into a property/value dictionary.
    '''
    declarations = {}
    for declaration in str(style).split(';'):
        if ':' not in declaration:
            continue
        (name, value) = declaration.split(':', 1)
        name = name.strip().lower()
        value = value.strip().lower().replace('!important', '').strip()
        if name:
            declarations[name] = value
    return declarations

def _style_hides_content(style: str | None) -> bool:
    '''
    Return True when inline CSS makes the element and its subtree invisible.
    '''
    if not style:
        return False
    declarations = _style_declarations(style)
    if declarations.get('display') == 'none':
        return True
    if declarations.get('visibility') in ('hidden', 'collapse'):
        return True

    opacity = declarations.get('opacity')
    if opacity is not None:
        try:
            if float(opacity) == 0:
                return True
        except ValueError:
            pass

    if (
            _pixel_dimension(declarations.get('max-height')) == 0 and
            declarations.get('overflow') == 'hidden'
        ):
        return True
    return False

def _element_alt_text(element: bs4.element.Tag) -> str:
    '''
    Return the alt text to use in plain text, or an empty string when the
    element is decorative or a tracking pixel.
    '''
    alt = element.get('alt')
    if alt is None:
        return ''
    alt = str(alt).strip()
    if not alt:
        return ''

    # Tracking pixels are usually 1x1 and should not contribute even when they
    # carry an alt attribute.
    width = _pixel_dimension(element.get('width'))
    height = _pixel_dimension(element.get('height'))
    if width is not None and height is not None and width <= 1 and height <= 1:
        return ''
    return alt

def _replace_media_with_alt_text(soup: bs4.BeautifulSoup) -> None:
    '''
    Replace images and image inputs with their alt text.
    '''
    for element in soup.find_all(['img', 'area', 'input']):
        if element.name == 'input':
            if str(element.get('type', '')).strip().lower() != 'image':
                continue
        alt = _element_alt_text(element)
        if alt:
            element.replace_with(alt)

def _remove_hidden_content(soup: bs4.BeautifulSoup) -> None:
    '''
    Remove elements hidden by the hidden attribute or inline CSS.
    '''
    for element in list(soup.find_all(True)):
        if getattr(element, 'decomposed', False) or element.parent is None:
            continue
        if element.has_attr('hidden'):
            element.decompose()
            continue
        style = element.get('style')
        if style and _style_hides_content(style):
            element.decompose()

def text_from_html(html: str) -> str:
    '''
    Convert HTML into a single-line text preview, dropping chaff tags and
    using image alt text where available.
    '''
    if not html:
        return ''
    soup = bs4.BeautifulSoup(html, 'html.parser')
    for chaff in soup.find_all(['script', 'style', 'head', 'title', 'noscript']):
        chaff.decompose()
    # Hidden preheader text is often useful as the snippet, so it is kept here.
    _replace_media_with_alt_text(soup)
    text = soup.get_text(' ')
    text = re.sub(r'\s+', ' ', text)
    return text.strip()

# Invisible characters which some mail uses as spacing or padding. They are
# kept when they sit between two non-whitespace characters, where they can
# affect text shaping, and removed when they are adjacent to whitespace or a
# text boundary, where they serve no purpose. ZWNJ, ZWJ, and the bidi marks
# are intentionally absent because they can affect shaping or ordering even
# next to whitespace.
DANGLING_INVISIBLE_CHARACTERS = ''.join((
    '\u00ad',  # SOFT HYPHEN
    '\u034f',  # COMBINING GRAPHEME JOINER
    '\u115f',  # HANGUL CHOSEONG FILLER
    '\u1160',  # HANGUL JUNGSEONG FILLER
    '\u180e',  # MONGOLIAN VOWEL SEPARATOR
    '\u200b',  # ZERO WIDTH SPACE
    '\u2060',  # WORD JOINER
    '\u2800',  # BRAILLE PATTERN BLANK
    '\u3164',  # HANGUL FILLER
    '\ufeff',  # ZERO WIDTH NO-BREAK SPACE
    '\uffa0',  # HALFWIDTH HANGUL FILLER
))
_INVISIBLE_CLASS = '[' + re.escape(DANGLING_INVISIBLE_CHARACTERS) + ']'
DANGLING_INVISIBLE_RE = re.compile(
    '(?<!\\S)' + _INVISIBLE_CLASS + '+|' + _INVISIBLE_CLASS + '+(?!\\S)'
)

def normalize_plain_text(text: str) -> str:
    '''
    Normalize line endings and whitespace, remove dangling invisible
    characters, and limit consecutive blank lines.
    '''
    if not text:
        return ''
    text = text.replace('\r\n', '\n').replace('\r', '\n')
    text = DANGLING_INVISIBLE_RE.sub('', text)
    # Collapse every horizontal whitespace character, including the Unicode
    # spaces which HTML mail uses for indentation and padding.
    text = re.sub(r'[^\S\n]+', ' ', text)
    text = re.sub(r' *\n *', '\n', text)
    text = re.sub(r'\n{3,}', '\n\n', text)
    return text.strip()

HTML_BLOCK_TAGS = (
    'address', 'article', 'aside', 'blockquote', 'caption', 'center', 'dd',
    'details', 'dialog', 'div', 'dl', 'dt', 'fieldset', 'figcaption',
    'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'header', 'legend', 'li', 'main', 'menu', 'nav', 'ol', 'p', 'pre',
    'section', 'summary', 'table', 'tbody', 'tfoot', 'thead', 'tr', 'ul',
)

def _link_target_for_text(href: str | None) -> str | None:
    '''
    Return the link target as it should appear in the plain text, or None when
    the target is not useful outside an HTML rendering.
    '''
    if href is None:
        return None
    href = str(href).strip()
    if not href:
        return None

    # Browsers ignore whitespace and control characters inside schemes, so
    # normalize them before deciding whether the target is useful.
    scheme = re.sub(r'[\x00-\x20\x7f]+', '', href).lower()
    if scheme.startswith(('javascript:', 'vbscript:', 'data:', 'cid:')):
        return None
    if href.startswith('#'):
        return None
    if scheme.startswith('mailto:'):
        return href.split(':', 1)[1].split('?', 1)[0].strip() or None
    if scheme.startswith('tel:'):
        return href.split(':', 1)[1].split('?', 1)[0].strip() or None
    return href

def html_to_text(html: str) -> str:
    '''
    Convert HTML mail into plain text while keeping paragraph boundaries.
    '''
    if not html:
        return ''
    soup = bs4.BeautifulSoup(html, 'html.parser')
    for chaff in soup.find_all(['script', 'style', 'head', 'title', 'noscript']):
        chaff.decompose()
    _remove_hidden_content(soup)
    _replace_media_with_alt_text(soup)
    for br in soup.find_all('br'):
        br.replace_with('\n')
    for hr in soup.find_all('hr'):
        hr.replace_with('\n\n---\n\n')
    for cell in soup.find_all(['td', 'th']):
        cell.insert_after('\t')
    for block in soup.find_all(HTML_BLOCK_TAGS):
        if block.name in ('li', 'tr', 'dt', 'dd'):
            block.insert_after('\n')
        else:
            block.insert_before('\n\n')
            block.insert_after('\n\n')
    for item in soup.find_all('li'):
        item.insert_before('- ')

    # The reader shows link targets, so spell them out in the plain text unless
    # the target is unusable outside HTML or the visible text already contains
    # it. This runs after the structure conversions above so the anchor text
    # already contains any line breaks contributed by its children.
    for anchor in soup.find_all('a'):
        text = anchor.get_text()
        target = _link_target_for_text(anchor.get('href'))
        if not target:
            anchor.replace_with(text)
        elif not text.strip():
            anchor.replace_with(f'<{target}>')
        elif target in text:
            anchor.replace_with(text)
        else:
            anchor.replace_with(f'{text} <{target}>')

    text = soup.get_text('')
    return normalize_plain_text(text)

def snippet_from_message(message: email.message.Message) -> str:
    '''
    Return a short plain-text preview from the plain part, or from the
    HTML part when no plain part exists.
    '''
    plain = find_text_part(message, 'plain')
    if plain is not None:
        text = part_text(plain)
    else:
        html_part = find_text_part(message, 'html')
        if html_part is None:
            return ''
        text = text_from_html(part_text(html_part))
    text = DANGLING_INVISIBLE_RE.sub('', text)
    text = re.sub(r'\s+', ' ', text).strip()
    return text[:280]

####################################################################################################
# META

def _part_meta(index: int, part: email.message.Message) -> dict[str, typing.Any]:
    '''
    Build the JSON-serializable metadata dictionary for one MIME leaf part.
    '''
    payload = part_payload_bytes(part)
    return {
        'index': index,
        'content_type': part.get_content_type(),
        'charset': part.get_content_charset(),
        'filename': str(part.get_filename()) if part.get_filename() else None,
        'content_id': content_id_of(part),
        'disposition': part.get_content_disposition(),
        'size': len(payload),
    }

def build_meta(
        message: email.message.Message,
        *,
        internaldate: datetime.datetime | None = None,
        size: int | None = None,
        include_body: bool = True,
    ) -> dict[str, typing.Any]:
    '''
    Build the JSON-serializable metadata dictionary which sits beside the raw
    message in the database. The generated columns project the subject, sender,
    date, message-id and attachment flag out of this dictionary.
    '''
    internaldate_unix = datetime_to_timestamp(internaldate)
    date_unix = email_date_timestamp(message, fallback=internaldate_unix)
    if date_unix is None:
        # The generated date_unix column drives sorting and pagination, so keep
        # it non-null even for messages with no usable date at all.
        date_unix = 0

    meta = {
        'meta_version': constants.META_VERSION,
        'subject': header_value(message, 'Subject'),
        'from': header_addresses(message, 'From'),
        'sender': header_addresses(message, 'Sender'),
        'reply_to': header_addresses(message, 'Reply-To'),
        'to': header_addresses(message, 'To'),
        'cc': header_addresses(message, 'Cc'),
        'bcc': header_addresses(message, 'Bcc'),
        'date_header': header_value(message, 'Date'),
        'date_unix': date_unix,
        'internaldate_unix': internaldate_unix,
        'message_id': header_value(message, 'Message-ID'),
        'in_reply_to': header_value(message, 'In-Reply-To'),
        'references': header_message_ids(header_value(message, 'References')),
        'list_id': header_value(message, 'List-Id'),
        'size': size,
        'snippet': '',
        'has_html': False,
        'has_plain': False,
        'has_attachments': False,
        'parts': [],
        'attachments': [],
    }

    if not include_body:
        return meta

    parts = []
    attachments = []
    has_html = False
    has_plain = False

    for (index, part) in iter_leaf_parts(message):
        part_info = _part_meta(index, part)
        parts.append(part_info)

        content_type = part.get_content_type()
        if content_type == 'text/html' and not is_attachment_part(part):
            has_html = True
        elif content_type == 'text/plain' and not is_attachment_part(part):
            has_plain = True

        if part_info['filename'] or is_attachment_part(part):
            attachments.append({
                'index': index,
                'filename': part_info['filename'],
                'content_type': content_type,
                'size': part_info['size'],
                'content_id': part_info['content_id'],
                'disposition': part_info['disposition'],
            })

    meta['parts'] = parts
    meta['attachments'] = attachments
    meta['has_attachments'] = bool(attachments)
    meta['has_html'] = has_html
    meta['has_plain'] = has_plain
    meta['snippet'] = snippet_from_message(message)

    return meta

def parse_full_message(
        raw_bytes: bytes | bytearray,
        *,
        internaldate: datetime.datetime | None = None,
        size: int | None = None,
    ) -> tuple[email.message.EmailMessage, dict[str, typing.Any]]:
    '''
    Parse raw message bytes and build metadata including the body,
    returning (message, meta).
    '''
    if not isinstance(raw_bytes, (bytes, bytearray)):
        raise TypeError(raw_bytes)
    try:
        message = email.parser.BytesParser(policy=email.policy.default).parsebytes(raw_bytes)
    except Exception as exc:
        raise exceptions.BadEmail(str(exc))

    if size is None:
        size = len(raw_bytes)
    meta = build_meta(message, internaldate=internaldate, size=size, include_body=True)
    return (message, meta)

def parse_header_message(
        raw_bytes: bytes | bytearray,
        *,
        internaldate: datetime.datetime | None = None,
        size: int | None = None,
    ) -> tuple[email.message.EmailMessage, dict[str, typing.Any]]:
    '''
    Parse raw message bytes and build header-only metadata, returning
    (message, meta).
    '''
    if not isinstance(raw_bytes, (bytes, bytearray)):
        raise TypeError(raw_bytes)
    try:
        message = email.parser.BytesParser(policy=email.policy.default).parsebytes(raw_bytes)
    except Exception as exc:
        raise exceptions.BadEmail(str(exc))

    if size is None:
        size = len(raw_bytes)
    meta = build_meta(message, internaldate=internaldate, size=size, include_body=False)
    return (message, meta)

def headers_text(message: email.message.Message) -> str:
    '''
    Return the message headers as newline-separated "Name: value" text.
    '''
    lines = []
    for (key, value) in message.items():
        lines.append(f'{key}: {value}')
    return '\n'.join(lines)

def empty_meta(
        *,
        internaldate: datetime.datetime | None = None,
        size: int | None = None,
        error: str | BaseException | None = None,
    ) -> dict[str, typing.Any]:
    '''
    A minimal meta document for a message that could not be parsed. Keeping
    the row lets the UID checkpoint advance, so an unparseable message is not
    downloaded again on every refresh.
    '''
    timestamp = datetime_to_timestamp(internaldate) or 0
    meta = {
        'meta_version': constants.META_VERSION,
        'subject': None,
        'from': [],
        'sender': [],
        'reply_to': [],
        'to': [],
        'cc': [],
        'bcc': [],
        'date_header': None,
        'date_unix': timestamp,
        'internaldate_unix': timestamp,
        'message_id': None,
        'in_reply_to': None,
        'references': [],
        'list_id': None,
        'size': size,
        'snippet': '',
        'has_html': False,
        'has_plain': False,
        'has_attachments': False,
        'parts': [],
        'attachments': [],
    }
    if error:
        meta['parse_error'] = str(error)
    return meta

####################################################################################################
# HTML SANITIZATION

ALLOWED_TAGS = {
    'a', 'abbr', 'acronym', 'address', 'article', 'aside', 'audio', 'b', 'bdi', 'bdo',
    'big', 'blockquote', 'br', 'caption', 'center', 'cite', 'code', 'col', 'colgroup',
    'dd', 'del', 'details', 'dfn', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure',
    'font', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'i', 'img',
    'ins', 'kbd', 'li', 'main', 'mark', 'ol', 'p', 'pre', 'q', 's', 'samp', 'section',
    'small', 'source', 'span', 'strike', 'strong', 'sub', 'summary', 'sup', 'table',
    'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'tt', 'u', 'ul', 'var', 'video',
}

DROP_WITH_CONTENT = {
    'applet', 'base', 'button', 'canvas', 'embed', 'form', 'frame', 'frameset', 'head',
    'iframe', 'input', 'link', 'math', 'meta', 'noscript', 'object', 'option', 'script',
    'select', 'textarea', 'title',
}

ALLOWED_ATTRIBUTES = {
    'align', 'alt', 'background', 'bgcolor', 'border', 'cellpadding', 'cellspacing',
    'charset', 'class', 'color', 'colspan', 'controls', 'dir', 'face', 'height', 'href',
    'id', 'lang', 'poster', 'rowspan', 'size', 'src', 'srcset', 'start', 'style',
    'target', 'title', 'type', 'valign', 'width',
}

URL_ATTRIBUTES = {'href', 'src', 'background', 'poster'}

CSS_BAD_PATTERNS = (
    'expression(',
    'javascript:',
    '-moz-binding',
    'behavior:',
)

STYLE_TAG_BAD_PATTERNS = (
    '@import',
    'expression(',
    'javascript:',
    '-moz-binding',
    'behavior:',
)

def _url_is_safe(url: str | None, *, allow_data: bool = False) -> bool:
    '''
    Return True when a URL uses an allowed scheme or relative form. Data
    URLs are only allowed when allow_data is true and the data is an image.
    '''
    if url is None:
        return False
    url = str(url).strip()
    if not url:
        return False

    # Strip control characters that browsers ignore.
    url = re.sub(r'[\x00-\x20\x7f]+', '', url)
    lower = url.lower()

    if lower.startswith('javascript:') or lower.startswith('vbscript:'):
        return False
    if lower.startswith('data:'):
        return allow_data and lower.startswith('data:image/')
    if lower.startswith(('http:', 'https:', 'mailto:', 'cid:', 'tel:')):
        return True
    if url.startswith(('#', '/', './', '../')):
        return True
    # Relative URLs without a scheme.
    if ':' not in url.split('/', 1)[0]:
        return True
    return False

def _style_is_safe(style: str | None) -> bool:
    '''
    Return True when a style attribute does not contain known dangerous CSS.
    '''
    if not style:
        return True
    lower = str(style).lower()
    return not any(pattern in lower for pattern in CSS_BAD_PATTERNS)

def sanitize_email_html(html: str) -> str:
    '''
    Sanitize untrusted email HTML with an allowlist. The reader still renders
    this inside a sandboxed iframe with a restrictive CSP, so this is the
    first of two layers.
    '''
    if not html:
        return ''

    try:
        document = lxml.html.document_fromstring(html)
    except Exception:
        return '<pre>' + html_module.escape(html) + '</pre>'

    style_texts = []
    for style in list(document.xpath('//style')):
        text = style.text or ''
        lower = text.lower()
        if not any(pattern in lower for pattern in STYLE_TAG_BAD_PATTERNS):
            style_texts.append(f'<style>{text}</style>')
        style.drop_tree()

    for comment in list(document.xpath('//comment()')):
        if comment.getparent() is not None:
            comment.getparent().remove(comment)

    body = document.find('body')
    container = body if body is not None else document

    for element in list(container.iterdescendants()):
        if element.getparent() is None:
            # An ancestor (iframe, form, ...) was already dropped with its
            # entire subtree.
            continue

        if not isinstance(element.tag, str):
            element.drop_tree()
            continue

        tag = element.tag.lower()
        if tag in DROP_WITH_CONTENT:
            element.drop_tree()
            continue
        if tag not in ALLOWED_TAGS:
            element.drop_tag()
            continue

        for (attribute, value) in list(element.attrib.items()):
            attribute_lower = attribute.lower()

            if attribute_lower.startswith('on'):
                del element.attrib[attribute]
                continue

            if attribute_lower in URL_ATTRIBUTES:
                allow_data = attribute_lower != 'href'
                if not _url_is_safe(value, allow_data=allow_data):
                    del element.attrib[attribute]
                    continue

            if attribute_lower == 'style':
                if _style_is_safe(value):
                    continue
                del element.attrib[attribute]
                continue

            if attribute_lower == 'target':
                continue

            if attribute_lower not in ALLOWED_ATTRIBUTES:
                del element.attrib[attribute]

        if tag == 'a':
            if 'href' not in element.attrib:
                pass
            else:
                element.attrib['rel'] = 'noopener noreferrer'
                element.attrib['target'] = '_blank'

    inner = ''.join(
        lxml.html.tostring(child, encoding='unicode', method='html')
        for child in container
    )
    if style_texts:
        return '\n'.join(style_texts) + '\n' + inner
    return inner

REMOTE_URL_RE = re.compile(
    r'''(?:src|srcset|background|poster)\s*=\s*["']?\s*(?:https?:)?//''',
    flags=re.IGNORECASE,
)
CSS_URL_RE = re.compile(
    r'''url\(\s*["']?\s*(?:https?:)?//''',
    flags=re.IGNORECASE,
)

def has_remote_content(html: str) -> bool:
    '''
    Return True when the HTML references a remote resource.
    '''
    if not html:
        return False
    return bool(REMOTE_URL_RE.search(html) or CSS_URL_RE.search(html))

####################################################################################################
# READER PAYLOAD

def inline_image_map(message: email.message.Message) -> dict[str, int]:
    '''
    Map Content-IDs to leaf part indexes for inline images.
    '''
    mapping = {}
    for (index, part) in iter_leaf_parts(message):
        if not part.get_content_type().startswith('image/'):
            continue
        content_id = content_id_of(part)
        if content_id:
            mapping[content_id] = index
    return mapping

def body_for_message(raw_bytes: bytes | bytearray) -> dict[str, typing.Any]:
    '''
    Build the reader payload for a message: sanitized HTML, plain text,
    headers, attachments, and inline image references.
    '''
    if not raw_bytes:
        raise exceptions.MessageNotCached('')

    (message, meta) = parse_full_message(raw_bytes)

    plain = find_text_part(message, 'plain')
    html_part = find_text_part(message, 'html')

    plain_text = normalize_plain_text(part_text(plain)) if plain is not None else ''
    html = part_text(html_part) if html_part is not None else ''

    if not plain_text and html:
        plain_text = html_to_text(html)

    sanitized = sanitize_email_html(html)
    remote_content = has_remote_content(sanitized)

    return {
        'subject': meta['subject'],
        'from': meta['from'],
        'to': meta['to'],
        'cc': meta['cc'],
        'date_unix': meta['date_unix'],
        'message_id': meta['message_id'],
        'html': sanitized,
        'text': plain_text,
        'headers': headers_text(message),
        'inline_images': inline_image_map(message),
        'remote_content': remote_content,
        'attachments': meta['attachments'],
    }

def part_payload(
        raw_bytes: bytes | bytearray,
        part_index: int,
    ) -> dict[str, typing.Any]:
    '''
    Return the payload and metadata for one leaf part index, or raise
    NoSuchPart.
    '''
    (message, meta) = parse_full_message(raw_bytes)
    for (index, part) in iter_leaf_parts(message):
        if index != part_index:
            continue
        return {
            'bytes': part_payload_bytes(part),
            'content_type': part.get_content_type(),
            'filename': part.get_filename(),
            'disposition': part.get_content_disposition(),
            'content_id': content_id_of(part),
        }
    raise exceptions.NoSuchPart(part_index)

####################################################################################################
# IMAP

def make_ssl_context() -> ssl.SSLContext:
    '''
    Prefer the certifi CA bundle when available. Python's Windows default
    certificate store can lag behind certificate renewals.
    '''
    if certifi is not None:
        try:
            return ssl.create_default_context(cafile=certifi.where())
        except Exception:
            log.warning('Could not load the certifi CA bundle.', exc_info=True)
    return ssl.create_default_context()

def connect_imap(account: objects.Account) -> ImapClient:
    '''
    Open and authenticate an IMAP connection. The caller owns the connection
    and is responsible for logging out.

    Offline accounts have no server. They receive a database-backed client
    with the same interface, so sync and message actions use one code path.
    '''
    if getattr(account, 'offline', False):
        from . import offline
        return offline.OfflineClient(account)

    ssl_context = None
    if account.ssl or account.starttls:
        ssl_context = make_ssl_context()

    try:
        client = imapclient.IMAPClient(
            host=account.host,
            port=account.port,
            ssl=account.ssl,
            ssl_context=ssl_context,
            timeout=imapclient.SocketTimeout(
                connect=constants.IMAP_CONNECT_TIMEOUT,
                read=constants.IMAP_READ_TIMEOUT,
            ),
        )
    except Exception as exc:
        raise exceptions.MailServerConnectionError(str(exc))

    try:
        client.normalise_times = False
        if account.starttls and not account.ssl:
            client.starttls(ssl_context=ssl_context)
        client.login(account.username, account.password)
    except Exception as exc:
        with contextlib.suppress(Exception):
            client.shutdown()
        raise exceptions.MailServerLoginError(str(exc))

    return client

@contextlib.contextmanager
def imap_connection(
        account: objects.Account,
        *,
        folder: str | None = None,
        readonly: bool = False,
    ) -> typing.Iterator[ImapClient]:
    '''
    Context manager yielding an authenticated IMAP client, optionally
    with a folder selected, and logging out on exit.
    '''
    client = connect_imap(account)
    try:
        if folder is not None:
            client.select_folder(folder, readonly=readonly)
        yield client
    finally:
        with contextlib.suppress(Exception):
            client.logout()

def enable_condstore(client: ImapClient) -> bool:
    '''
    Return True when the server advertises CONDSTORE, attempting to enable
    it when the server also supports ENABLE.
    '''
    if not client.has_capability('CONDSTORE'):
        return False
    try:
        if client.has_capability('ENABLE'):
            client.enable('CONDSTORE')
    except Exception:
        log.debug('Could not ENABLE CONDSTORE, continuing without it.')
    return True

COPYUID_RE = re.compile(
    rb'\[COPYUID\s+(\d+)\s+([0-9,:]+)\s+([0-9,:]+)\]',
    re.IGNORECASE,
)
# imaplib stores the contents of a [COPYUID ...] response code under its own
# untagged_responses key, with the brackets removed.
COPYUID_DATA_RE = re.compile(
    rb'^\s*(\d+)\s+([0-9,:]+)\s+([0-9,:]+)\s*$',
)

def _response_bytes(value: typing.Any) -> bytes | None:
    '''
    Coerce a response value to bytes, or return None for unsupported types.
    '''
    if isinstance(value, bytes):
        return value
    if isinstance(value, str):
        return value.encode('ascii', 'replace')
    return None

def _parse_uid_set(text: bytes) -> list[int]:
    '''
    Parse a comma-separated IMAP UID set into a list of integers, expanding
    ranges and rejecting malformed or excessively large ones.
    '''
    uids = []
    for part in text.split(b','):
        part = part.strip()
        if not part:
            continue
        if b':' in part:
            (start, end) = part.split(b':', 1)
            start = int(start)
            end = int(end)
            if end < start or end - start > 1000:
                raise ValueError(text)
            uids.extend(range(start, end + 1))
        else:
            uids.append(int(part))
    return uids

def _copyuid_from_match(
        match: re.Match[bytes],
    ) -> tuple[int, dict[int, int]] | None:
    '''
    Build (uidvalidity, {source_uid: destination_uid}) from a COPYUID regex
    match, or return None when the UID sets are invalid.
    '''
    try:
        uidvalidity = int(match.group(1))
        source_uids = _parse_uid_set(match.group(2))
        destination_uids = _parse_uid_set(match.group(3))
    except ValueError:
        return None
    if not source_uids or len(source_uids) != len(destination_uids):
        return None
    return (uidvalidity, dict(zip(source_uids, destination_uids)))

def parse_copyuid(
        value: typing.Any,
    ) -> tuple[int, dict[int, int]] | None:
    '''
    Parse a COPYUID response code (RFC 4315) from a response string.

    The bracketed "[COPYUID uidvalidity source-uids destination-uids]" form
    is what imapclient returns for UID COPY. The bare "<uidvalidity>
    <source-uids> <destination-uids>" form is how imaplib stores the contents
    of the response code in its untagged_responses map.
    '''
    value = _response_bytes(value)
    if not value:
        return None
    match = COPYUID_RE.search(value)
    if match is not None:
        return _copyuid_from_match(match)
    match = COPYUID_DATA_RE.match(value)
    if match is not None:
        return _copyuid_from_match(match)
    return None

def _untagged_values(client: ImapClient, name: str) -> list[bytes]:
    '''
    Return the values stored under name in imaplib's untagged_responses map
    without consuming them.
    '''
    imap = getattr(client, '_imap', None)
    untagged = getattr(imap, 'untagged_responses', None)
    if not untagged:
        return []
    values = []
    for key in (name, name.encode('ascii')):
        try:
            entries = untagged.get(key) or []
        except (AttributeError, TypeError):
            entries = []
        for value in entries:
            value = _response_bytes(value)
            if value is not None:
                values.append(value)
    return values

def untagged_ok_responses(client: ImapClient) -> list[bytes]:
    '''
    Return the untagged OK response texts currently queued on the imapclient
    connection.
    '''
    return _untagged_values(client, 'OK')

def untagged_copyuid_responses(client: ImapClient) -> list[bytes]:
    '''
    Return the COPYUID response-code entries queued on the imapclient
    connection. imaplib records both tagged and untagged COPYUID codes here,
    with the surrounding brackets removed.
    '''
    return _untagged_values(client, 'COPYUID')

def copyuid_from_response(
        client: ImapClient,
        response: typing.Any,
        *,
        before: typing.Iterable[bytes] = (),
        before_copyuid: typing.Iterable[bytes] = (),
    ) -> tuple[int, dict[int, int]] | None:
    '''
    Find the COPYUID mapping for a UID COPY or UID MOVE command.

    imapclient returns the tagged response data for UID COPY, but its MOVE
    wrapper returns None because imaplib's UID handler only returns untagged
    FETCH data. The COPYUID code is still queued in imaplib's
    untagged_responses map, so both locations are checked.
    '''
    candidates = []
    if isinstance(response, (list, tuple)):
        candidates.extend(response)
    elif response is not None:
        candidates.append(response)
    for value in candidates:
        parsed = parse_copyuid(value)
        if parsed is not None:
            return parsed

    before = set(before)
    for value in untagged_ok_responses(client):
        if value in before:
            continue
        parsed = parse_copyuid(value)
        if parsed is not None:
            return parsed

    before_copyuid = set(before_copyuid)
    for value in untagged_copyuid_responses(client):
        if value in before_copyuid:
            continue
        parsed = parse_copyuid(value)
        if parsed is not None:
            return parsed
    return None

# imaplib stores the contents of a [MODIFIED ...] response code in its own
# untagged_responses map, and some servers put it in the tagged response text
# instead. Both forms are accepted.
MODIFIED_RE = re.compile(rb'\[MODIFIED\s+([0-9,:\s]+)\]', re.IGNORECASE)

def _pop_untagged_values(client: ImapClient, name: str) -> list[bytes]:
    '''
    Remove and return the values stored under name in imaplib's
    untagged_responses map.
    '''
    imap = getattr(client, '_imap', None)
    untagged = getattr(imap, 'untagged_responses', None)
    if not untagged:
        return []
    values = []
    for key in (name, name.encode('ascii')):
        try:
            entries = untagged.pop(key, None) or []
        except AttributeError:
            entries = []
        for value in entries:
            value = _response_bytes(value)
            if value is not None:
                values.append(value)
    return values

def _parse_uid_text(text: bytes) -> list[int]:
    '''
    Parse a UID set that may contain spaces.
    '''
    text = text.replace(b' ', b'')
    return _parse_uid_set(text)

def modified_from_response(
        client: ImapClient,
        data: typing.Iterable[typing.Any] = (),
    ) -> set[int]:
    '''
    Return the set of UIDs a conditional STORE refused because the message
    changed since the supplied UNCHANGEDSINCE value.
    '''
    uids = set()
    for value in _pop_untagged_values(client, 'MODIFIED'):
        try:
            uids.update(_parse_uid_text(value))
        except ValueError:
            log.debug('Could not parse MODIFIED response %r.', value)
    for value in data or ():
        value = _response_bytes(value)
        if not value:
            continue
        match = MODIFIED_RE.search(value)
        if match is None:
            continue
        try:
            uids.update(_parse_uid_set(match.group(1).replace(b' ', b'')))
        except ValueError:
            log.debug('Could not parse MODIFIED response %r.', value)
    return uids

def conditional_store(
        client: ImapClient,
        folder_name: str,
        uids: typing.Iterable[int],
        *,
        add: typing.Iterable[bytes | str] = (),
        remove: typing.Iterable[bytes | str] = (),
        since: int,
    ) -> tuple[set[int], set[int]]:
    '''
    Perform a conditional STORE (UNCHANGEDSINCE) for one flag operation.

    imapclient's add_flags / remove_flags cannot send the UNCHANGEDSINCE
    modifier, so this drops to imaplib for one UID STORE. The folder must be
    selected; it is selected here to keep the call self-contained.

    Returns (accepted_uids, modified_uids). modified_uids are the messages
    the server refused because their mod-sequence was newer than `since`.
    '''
    uids = [int(uid) for uid in uids]
    if not uids:
        return (set(), set())
    if add and remove:
        raise ValueError('add and remove are mutually exclusive')
    if not add and not remove:
        return (set(uids), set())

    client.select_folder(folder_name, readonly=False)
    uid_set = ','.join(str(uid) for uid in uids)
    item = '+FLAGS' if add else '-FLAGS'
    flags = ' '.join(decode_flag(flag) for flag in (add or remove))
    flags = f'({flags})'

    typ, data = client._imap.uid(
        'STORE',
        uid_set,
        f'(UNCHANGEDSINCE {int(since)})',
        item,
        flags,
    )
    modified = modified_from_response(client, data or ())
    if typ != 'OK' and not modified:
        raise exceptions.MailServerActionError(str(data))
    accepted = set(uids) - modified
    return (accepted, modified)

# Authenticated sessions are kept open across message actions so that clicking
# through a mailbox does not perform a full IMAP login for every read / flag /
# move. Sync itself uses its own short-lived connection.
_IMAP_SESSIONS = {}
_IMAP_SESSION_LOCKS = {}
_IMAP_SESSIONS_LOCK = threading.Lock()

def _imap_session_key(
        account: objects.Account,
    ) -> tuple[str, int, bool, bool, str, str]:
    '''
    Build the cache key that identifies an account's IMAP connection
    settings.
    '''
    return (
        account.host,
        account.port,
        bool(account.ssl),
        bool(account.starttls),
        account.username,
        account.password,
    )

def _imap_session_lock(account_id: int) -> _thread.RLock:
    '''
    Return the lock that serializes IMAP operations for one account.
    '''
    with _IMAP_SESSIONS_LOCK:
        lock = _IMAP_SESSION_LOCKS.get(account_id)
        if lock is None:
            lock = threading.RLock()
            _IMAP_SESSION_LOCKS[account_id] = lock
        return lock

def drop_imap_session(account_id: int) -> None:
    '''
    Close and forget the cached IMAP session for an account, if present.
    '''
    lock = _imap_session_lock(account_id)
    with lock:
        with _IMAP_SESSIONS_LOCK:
            entry = _IMAP_SESSIONS.pop(account_id, None)
        if entry is not None:
            try:
                entry['client'].logout()
            except Exception:
                try:
                    entry['client'].shutdown()
                except Exception:
                    pass

def imap_call(
        account: objects.Account,
        function: typing.Callable[[ImapClient], typing.Any],
    ) -> typing.Any:
    '''
    Run function(client) on a reusable authenticated connection for this
    account. The per-account lock serializes operations on that connection;
    different accounts can still operate in parallel.

    If the operation raises, the session is discarded so the next call starts
    with a fresh login. We deliberately do not retry inside this function,
    because retrying a MOVE or STORE after an ambiguous network failure could
    apply it twice.

    Offline accounts are not cached: their client is a thin database adapter,
    and a fresh one per call avoids keeping mutable selection state around.
    '''
    if getattr(account, 'offline', False):
        from . import offline
        return function(offline.OfflineClient(account))

    lock = _imap_session_lock(account.id)
    with lock:
        client = None
        stale = None
        last_used = 0
        with _IMAP_SESSIONS_LOCK:
            entry = _IMAP_SESSIONS.get(account.id)
            if entry is not None and entry['key'] != _imap_session_key(account):
                stale = _IMAP_SESSIONS.pop(account.id)
                entry = None
            if entry is not None:
                client = entry['client']
                last_used = entry.get('last_used', 0)

        if stale is not None:
            try:
                stale['client'].logout()
            except Exception:
                pass

        if client is not None:
            # A long-idle connection may already be dead. NOOP before we
            # attempt a real action so a stale socket does not surface as a
            # failed read or flag change.
            if time.monotonic() - last_used > 60:
                try:
                    client.noop()
                except Exception:
                    drop_imap_session(account.id)
                    client = None

        if client is None:
            client = connect_imap(account)
            with _IMAP_SESSIONS_LOCK:
                _IMAP_SESSIONS[account.id] = {
                    'key': _imap_session_key(account),
                    'client': client,
                    'last_used': time.monotonic(),
                }

        try:
            result = function(client)
        except Exception:
            drop_imap_session(account.id)
            raise

        with _IMAP_SESSIONS_LOCK:
            entry = _IMAP_SESSIONS.get(account.id)
            if entry is not None and entry['client'] is client:
                entry['last_used'] = time.monotonic()
        return result

def decode_flag(flag: bytes | str) -> str:
    '''
    Decode an IMAP flag from bytes to str.
    '''
    if isinstance(flag, bytes):
        return flag.decode('ascii', 'replace')
    return str(flag)

def flags_to_booleans(
        flags: typing.Iterable[bytes | str],
    ) -> dict[str, bool]:
    '''
    Convert IMAP flags into the boolean fields stored in the database.
    '''
    flags = {decode_flag(flag) for flag in flags}
    return {
        'seen': '\\Seen' in flags,
        'flagged': '\\Flagged' in flags,
        'answered': '\\Answered' in flags,
        'imap_deleted': '\\Deleted' in flags,
        'draft': '\\Draft' in flags,
    }

def booleans_to_flags(**booleans: bool) -> list[bytes]:
    '''
    Convert boolean flag fields into a list of IMAP flag bytes.
    '''
    mapping = {
        'seen': b'\\Seen',
        'flagged': b'\\Flagged',
        'answered': b'\\Answered',
        'imap_deleted': b'\\Deleted',
        'draft': b'\\Draft',
    }
    return [flag for (name, flag) in mapping.items() if booleans.get(name)]

POPULAR_SPECIAL_FOLDER_NAMES = {
    constants.SPECIAL_USE_TRASH: {
        'trash', 'deleted', 'deleted items', 'deleted messages', 'bin',
    },
    constants.SPECIAL_USE_SENT: {
        'sent', 'sent items', 'sent messages', 'sent mail',
    },
    constants.SPECIAL_USE_DRAFTS: {
        'drafts', 'draft',
    },
    constants.SPECIAL_USE_JUNK: {
        'junk', 'spam', 'bulk mail',
    },
    constants.SPECIAL_USE_ARCHIVE: {
        'archive', 'archives',
    },
}

def folder_special_use(
        flags: typing.Iterable[bytes | str] | bytes | str | None,
        name: str | bytes,
    ) -> str | None:
    '''
    Determine the special-use role of a folder from its IMAP flags, its
    name, and common fallback names.
    '''
    name = decode_text(name)
    if flags is None:
        flags = []
    elif isinstance(flags, (bytes, str)):
        flags = [flags]
    decoded = {decode_flag(flag) for flag in flags}
    for special_use in constants.SPECIAL_USES:
        if special_use == constants.SPECIAL_USE_INBOX:
            continue
        if special_use in decoded:
            return special_use
    if name.upper() == 'INBOX':
        return constants.SPECIAL_USE_INBOX

    # RFC 6154 special-use flags are optional. Fall back to the common names
    # used by servers that do not advertise them.
    last_segment = re.split(r'[./]', name)[-1].strip().lower()
    for (special_use, names) in POPULAR_SPECIAL_FOLDER_NAMES.items():
        if last_segment in names:
            return special_use
    return None

def decode_text(value: typing.Any) -> str | None:
    '''
    imapclient returns folder names as str but delimiters and flags as bytes.
    Normalize text-like values at the boundary so the database and templates
    never receive bytes.
    '''
    if value is None:
        return None
    if isinstance(value, bytes):
        return value.decode('utf-8', 'replace')
    return str(value)

def folder_display_name(
        name: str | bytes,
        delimiter: str | bytes | None,
    ) -> str:
    '''
    Return the last segment of a folder name, normalizing INBOX to Inbox.
    '''
    name = decode_text(name)
    delimiter = decode_text(delimiter)
    if name.upper() == 'INBOX':
        return 'Inbox'
    if not delimiter:
        return name
    parts = [part for part in name.split(delimiter) if part]
    if not parts:
        return name
    return parts[-1]

def folder_depth(
        name: str | bytes,
        delimiter: str | bytes | None,
    ) -> int:
    '''
    Return the nesting depth of a folder name using the given delimiter.
    '''
    name = decode_text(name)
    delimiter = decode_text(delimiter)
    if not delimiter:
        return 0
    return max(0, len([part for part in name.split(delimiter) if part]) - 1)

def folder_sort_key(
        name: str | bytes,
        special_use: str | None,
    ) -> tuple[int, str]:
    '''
    Return the sort key that places special folders in display order.
    '''
    priority = {
        constants.SPECIAL_USE_INBOX: 0,
        constants.SPECIAL_USE_DRAFTS: 1,
        constants.SPECIAL_USE_SENT: 2,
        constants.SPECIAL_USE_ARCHIVE: 3,
        constants.SPECIAL_USE_JUNK: 4,
        constants.SPECIAL_USE_TRASH: 9,
    }.get(special_use, 5)
    return (priority, decode_text(name).lower())

####################################################################################################
# MISC

def maybe_int(value: typing.Any) -> int | None:
    '''
    Convert a value to int, returning None when conversion fails.
    '''
    if value is None:
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None

def total_size(nbytes: int | None) -> str:
    '''
    Format a byte count as a short human-readable size.
    '''
    if nbytes is None:
        return ''
    nbytes = int(nbytes)
    for (suffix, scale) in [('GB', 1024 ** 3), ('MB', 1024 ** 2), ('KB', 1024)]:
        if nbytes >= scale:
            return f'{nbytes / scale:.1f} {suffix}'
    return f'{nbytes} B'
