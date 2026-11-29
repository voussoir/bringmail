import datetime
import os
import sys
import unittest

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

from bringmail import helpers

FIXTURE = os.path.join(os.path.dirname(__file__), 'fixtures', 'simple.eml')

class HelpersTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with open(FIXTURE, 'rb') as handle:
            cls.raw = handle.read()

    def test_parse_full_message(self):
        (message, meta) = helpers.parse_full_message(self.raw)
        self.assertEqual(meta['subject'], 'Hello ✓')
        self.assertEqual(meta['from'][0]['name'], 'Alice Example')
        self.assertEqual(meta['from'][0]['addr'], 'alice@example.com')
        self.assertEqual(
            meta['date_unix'],
            int(datetime.datetime(2026, 1, 1, 12, 34, 56, tzinfo=datetime.timezone.utc).timestamp()),
        )
        self.assertEqual(meta['message_id'], '<simple-1@example.com>')
        self.assertTrue(meta['has_attachments'])
        self.assertTrue(meta['has_html'])
        self.assertTrue(meta['has_plain'])
        self.assertIn('Hello plain text.', meta['snippet'])
        self.assertEqual(len(meta['attachments']), 1)
        self.assertEqual(meta['attachments'][0]['filename'], 'notes.txt')

    def test_snippet_removes_dangling_invisibles(self):
        junk = '\u034f'.encode('utf-8')

        raw = (
            b'From: a@example.com\r\n'
            b'Subject: plain snippet junk\r\n'
            b'Content-Type: text/plain; charset=utf-8\r\n'
            b'\r\n'
            + junk + b' ' + junk + b' Hello ' + junk + b'\r\n'
        )
        (message, meta) = helpers.parse_full_message(raw)
        self.assertEqual(meta['snippet'], 'Hello')

        raw = (
            b'From: a@example.com\r\n'
            b'Subject: html snippet junk\r\n'
            b'Content-Type: text/html; charset=utf-8\r\n'
            b'\r\n'
            b'<p>&#847; &#847; Hello &#847; &#847;</p>'
        )
        (message, meta) = helpers.parse_full_message(raw)
        self.assertEqual(meta['snippet'], 'Hello')

        raw = (
            b'From: a@example.com\r\n'
            b'Subject: html snippet alt\r\n'
            b'Content-Type: text/html; charset=utf-8\r\n'
            b'\r\n'
            b'<p><img src="logo.png" alt="BringMail logo"></p>'
        )
        (message, meta) = helpers.parse_full_message(raw)
        self.assertEqual(meta['snippet'], 'BringMail logo')

    def test_body_for_message(self):
        body = helpers.body_for_message(self.raw)
        self.assertIn('Hello <b>HTML</b> text.', body['html'])
        self.assertNotIn('<script', body['html'])
        self.assertIn('Hello plain text.', body['text'])
        self.assertEqual(len(body['attachments']), 1)
        self.assertFalse(body['remote_content'])
        self.assertIn('Subject:', body['headers'])

    def test_html_only_body_keeps_paragraphs(self):
        raw = (
            b'From: a@example.com\r\n'
            b'Subject: html only\r\n'
            b'Content-Type: text/html; charset=utf-8\r\n'
            b'\r\n'
            b'<html><body>'
            b'<p>First paragraph.</p>'
            b'<p>Second paragraph.</p>'
            b'<ul><li>One</li><li>Two</li></ul>'
            b'</body></html>'
        )
        body = helpers.body_for_message(raw)
        self.assertIn('First paragraph.\n\nSecond paragraph.', body['text'])
        self.assertIn('- One', body['text'])
        self.assertIn('- Two', body['text'])

    def test_html_only_body_keeps_extra_block_boundaries(self):
        raw = (
            b'From: a@example.com\r\n'
            b'Subject: extra block tags\r\n'
            b'Content-Type: text/html; charset=utf-8\r\n'
            b'\r\n'
            b'<html><body>'
            b'<p>Before<center>Centered</center>After</p>'
            b'<details><summary>Summary</summary>Details</details>'
            b'<dialog>Dialog text</dialog>'
            b'<fieldset><legend>Legend</legend>Field text</fieldset>'
            b'<menu><li>Menu one</li><li>Menu two</li></menu>'
            b'</body></html>'
        )
        body = helpers.body_for_message(raw)
        self.assertEqual(
            body['text'],
            'Before\n\nCentered\n\nAfter'
            '\n\nSummary\n\nDetails'
            '\n\nDialog text'
            '\n\nLegend\n\nField text'
            '\n\n- Menu one\n- Menu two',
        )

    def test_link_target_for_text(self):
        self.assertIsNone(helpers._link_target_for_text(None))
        self.assertIsNone(helpers._link_target_for_text(''))
        self.assertIsNone(helpers._link_target_for_text('#'))
        self.assertIsNone(helpers._link_target_for_text('#section'))
        self.assertIsNone(helpers._link_target_for_text('javascript:void(0)'))
        self.assertIsNone(helpers._link_target_for_text('java\tscript:void(0)'))
        self.assertIsNone(helpers._link_target_for_text('data:text/html;base64,AAAA'))
        self.assertIsNone(helpers._link_target_for_text('cid:image001'))
        self.assertEqual(
            helpers._link_target_for_text('mailto:user@example.com?subject=Hi'),
            'user@example.com',
        )
        self.assertEqual(
            helpers._link_target_for_text('tel:+15551234567'),
            '+15551234567',
        )
        self.assertEqual(
            helpers._link_target_for_text('https://example.com'),
            'https://example.com',
        )

    def test_html_only_body_filters_useless_link_targets(self):
        raw = (
            b'From: a@example.com\r\n'
            b'Subject: filtered links\r\n'
            b'Content-Type: text/html; charset=utf-8\r\n'
            b'\r\n'
            b'<html><body>'
            b'<p><a href="javascript:void(0)">JS</a></p>'
            b'<p><a href="java&#9;script:void(0)">Tabbed JS</a></p>'
            b'<p><a href="data:text/html;base64,AAAA">Data</a></p>'
            b'<p><a href="#">Hash</a></p>'
            b'<p><a href="cid:image001">CID</a></p>'
            b'<p><a href="mailto:user@example.com">Email us</a></p>'
            b'<p><a href="mailto:user@example.com?subject=Hi">Email</a></p>'
            b'<p><a href="tel:+15551234567">Call us</a></p>'
            b'<p><a href="https://example.com">Keep</a></p>'
            b'<p><a href="javascript:void(0)"></a></p>'
            b'</body></html>'
        )
        body = helpers.body_for_message(raw)
        self.assertEqual(
            body['text'],
            'JS\n\nTabbed JS\n\nData\n\nHash\n\nCID'
            '\n\nEmail us <user@example.com>'
            '\n\nEmail <user@example.com>'
            '\n\nCall us <+15551234567>'
            '\n\nKeep <https://example.com>',
        )

    def test_html_only_body_includes_image_alt_text(self):
        raw = (
            b'From: a@example.com\r\n'
            b'Subject: image alt\r\n'
            b'Content-Type: text/html; charset=utf-8\r\n'
            b'\r\n'
            b'<html><body>'
            b'<p>Logo: <img src="logo.png" alt="BringMail logo"></p>'
            b'<p><a href="https://example.com"><img src="home.png" alt="Home"></a></p>'
            b'<p><img src="pixel.gif" alt="tracking" width="1" height="1"></p>'
            b'<p><img src="decorative.png" alt=""></p>'
            b'<p><input type="image" src="button.png" alt="Submit"></p>'
            b'<p><map><area href="https://example.com" alt="Map link"></map></p>'
            b'</body></html>'
        )
        body = helpers.body_for_message(raw)
        self.assertEqual(
            body['text'],
            'Logo: BringMail logo'
            '\n\nHome <https://example.com>'
            '\n\nSubmit'
            '\n\nMap link',
        )

    def test_style_hides_content(self):
        self.assertTrue(helpers._style_hides_content('display:none'))
        self.assertTrue(helpers._style_hides_content('DISPLAY: none !IMPORTANT'))
        self.assertTrue(helpers._style_hides_content('visibility:hidden'))
        self.assertTrue(helpers._style_hides_content('visibility:collapse'))
        self.assertTrue(helpers._style_hides_content('opacity:0.0'))
        self.assertTrue(helpers._style_hides_content('max-height:0px;overflow:hidden'))
        self.assertFalse(helpers._style_hides_content('mso-hide:all'))
        self.assertFalse(helpers._style_hides_content('font-size:0'))
        self.assertFalse(helpers._style_hides_content('max-height:0'))
        self.assertFalse(helpers._style_hides_content('overflow:hidden'))
        self.assertFalse(helpers._style_hides_content(''))

    def test_html_only_body_removes_hidden_content(self):
        raw = (
            b'From: a@example.com\r\n'
            b'Subject: hidden content\r\n'
            b'Content-Type: text/html; charset=utf-8\r\n'
            b'\r\n'
            b'<html><body>'
            b'<span style="display:none !important">Hidden preheader.</span>'
            b'<span style="visibility:hidden">Hidden visibility.</span>'
            b'<span style="opacity:0">Hidden opacity.</span>'
            b'<span style="max-height:0;overflow:hidden">Hidden height.</span>'
            b'<span hidden>Hidden attribute.</span>'
            b'<p>Hello hello!</p>'
            b'<p>Barely made it under the wire here.</p>'
            b'</body></html>'
        )
        body = helpers.body_for_message(raw)
        self.assertEqual(
            body['text'],
            'Hello hello!\n\nBarely made it under the wire here.',
        )

    def test_html_only_body_shows_link_targets(self):
        raw = (
            b'From: a@example.com\r\n'
            b'Subject: html links\r\n'
            b'Content-Type: text/html; charset=utf-8\r\n'
            b'\r\n'
            b'<html><body>'
            b'<p>Visit <a href="https://google.com">Google</a> today.</p>'
            b'<p><a href="https://example.com/only">https://example.com/only</a></p>'
            b'<p><a href="https://example.com/in">See https://example.com/in here</a></p>'
            b'<p><a href="  https://example.com/spaced  ">Spaced</a></p>'
            b'<p><a>No href</a></p>'
            b'<p><a href="https://example.com/empty"></a></p>'
            b'<p><a href="https://example.com/text"><b>Bold</b> link</a></p>'
            b'<ul><li><a href="https://example.com/list">List</a></li></ul>'
            b'</body></html>'
        )
        body = helpers.body_for_message(raw)
        self.assertEqual(
            body['text'],
            'Visit Google <https://google.com> today.'
            '\n\nhttps://example.com/only'
            '\n\nSee https://example.com/in here'
            '\n\nSpaced <https://example.com/spaced>'
            '\n\nNo href'
            '\n\n<https://example.com/empty>'
            '\n\nBold link <https://example.com/text>'
            '\n\n- List <https://example.com/list>',
        )

    def test_html_only_body_collapses_unicode_spaces(self):
        raw = (
            b'From: a@example.com\r\n'
            b'Subject: html spaces\r\n'
            b'Content-Type: text/html; charset=utf-8\r\n'
            b'\r\n'
            b'<html><body>'
            b'<p>First&emsp;&emsp;&emsp;paragraph.</p>'
            b'<p>&emsp;&emsp;</p>'
            b'<p>&emsp;&emsp;Second paragraph.</p>'
            b'</body></html>'
        )
        body = helpers.body_for_message(raw)
        self.assertEqual(body['text'], 'First paragraph.\n\nSecond paragraph.')

    def test_html_only_body_removes_dangling_invisibles(self):
        raw = (
            b'From: a@example.com\r\n'
            b'Subject: html junk\r\n'
            b'Content-Type: text/html; charset=utf-8\r\n'
            b'\r\n'
            b'<html><body>'
            b'<p>Hello</p>'
            b'<p>&#847; &#847; &#847; &#847; &#847;</p>'
            b'<p>World</p>'
            b'</body></html>'
        )
        body = helpers.body_for_message(raw)
        self.assertEqual(body['text'], 'Hello\n\nWorld')

    def test_normalize_plain_text(self):
        text = helpers.normalize_plain_text(
            '  first line\r\n\r\n\r\nsecond line  \r\n'
        )
        self.assertEqual(text, 'first line\n\nsecond line')

        text = helpers.normalize_plain_text(
            'first\u2003\u2003line\n'
            '\u2003\u2003\n'
            'second\u00a0\u00a0line'
        )
        self.assertEqual(text, 'first line\n\nsecond line')

        text = helpers.normalize_plain_text(
            'Hello\n'
            '\u034f \u034f \u034f \u034f \u034f\n'
            'World'
        )
        self.assertEqual(text, 'Hello\n\nWorld')

        text = helpers.normalize_plain_text('\u034f\u034fHello\u034f\u034f')
        self.assertEqual(text, 'Hello')

        # A joiner between two real characters is doing its job, so it stays.
        text = helpers.normalize_plain_text('A\u034f\u0301')
        self.assertEqual(text, 'A\u034f\u0301')

    def test_sanitizer(self):
        dirty = '''
        <p onclick="evil()">hello
        <a href="javascript:evil()">bad</a>
        <a href="https://example.com">good</a>
        <script>evil()</script>
        <img src="https://tracker.example.com/pixel.gif">
        </p>
        '''
        clean = helpers.sanitize_email_html(dirty)
        self.assertNotIn('<script', clean)
        self.assertNotIn('onclick', clean)
        self.assertNotIn('javascript:', clean)
        self.assertIn('https://example.com', clean)
        self.assertTrue(helpers.has_remote_content(clean))
        self.assertNotIn('tracker', helpers.sanitize_email_html('<script>x</script>'))

    def test_part_payload(self):
        # Leaves in walk order: text/plain alternative (0), text/html
        # alternative (1), notes.txt attachment (2).
        part = helpers.part_payload(self.raw, 2)
        self.assertEqual(part['filename'], 'notes.txt')
        self.assertIn(b'Attachment contents.', part['bytes'])

    def test_folder_special_use_fallbacks(self):
        from bringmail import constants
        self.assertEqual(
            helpers.folder_special_use((), 'INBOX'),
            constants.SPECIAL_USE_INBOX,
        )
        self.assertEqual(
            helpers.folder_special_use((), '[Gmail]/Trash'),
            constants.SPECIAL_USE_TRASH,
        )
        self.assertEqual(
            helpers.folder_special_use((b'\\Sent',), 'Gesendet'),
            constants.SPECIAL_USE_SENT,
        )
        self.assertEqual(
            helpers.folder_special_use((), 'INBOX.Deleted Items'),
            constants.SPECIAL_USE_TRASH,
        )
        self.assertEqual(
            helpers.folder_display_name('INBOX', '/'),
            'Inbox',
        )
        self.assertEqual(
            helpers.folder_display_name('INBOX.Subfolder', b'.'),
            'Subfolder',
        )
        self.assertEqual(helpers.folder_depth('INBOX.Subfolder', b'.'), 1)
        self.assertEqual(
            helpers.folder_display_name('INBOX/Subfolder', b'/'),
            'Subfolder',
        )
        self.assertEqual(helpers.folder_depth('INBOX/Subfolder', b'/'), 1)

    def test_parse_copyuid(self):
        self.assertEqual(
            helpers.parse_copyuid(b'[COPYUID 1234 1 5678] Move completed.'),
            (1234, {1: 5678}),
        )
        self.assertEqual(
            helpers.parse_copyuid('[COPYUID 1 7:8 20:21] OK'),
            (1, {7: 20, 8: 21}),
        )
        self.assertEqual(
            helpers.parse_copyuid(b'1 42 57'),
            (1, {42: 57}),
        )
        self.assertIsNone(helpers.parse_copyuid(b'Move completed.'))
        self.assertIsNone(helpers.parse_copyuid(None))
        self.assertIsNone(helpers.parse_copyuid(b'[COPYUID 1 1:2 5] OK'))

    def test_date_fallback(self):
        internaldate = datetime.datetime(2025, 5, 4, 3, 2, 1, tzinfo=datetime.timezone.utc)
        raw = (
            b'From: a@example.com\r\n'
            b'Subject: no date\r\n'
            b'Content-Type: text/plain\r\n'
            b'\r\n'
            b'body\r\n'
        )
        (message, meta) = helpers.parse_full_message(raw, internaldate=internaldate)
        self.assertEqual(meta['date_unix'], int(internaldate.timestamp()))

if __name__ == '__main__':
    unittest.main()
