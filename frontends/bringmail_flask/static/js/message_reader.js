"use strict";

// Reusable message reading panel.
//
// The panel markup lives in templates/reader.html and is included by both the
// three-panel mail page and the dedicated single-message page. This module owns
// the subject, address metadata, attachments, HTML / plain text switching,
// remote image blocking, and header view for that panel.
const MessageReader = (function()
{
    const BLOCKED_IMAGE = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="32">' +
        '<rect width="100%" height="100%" fill="#eeeeee"/>' +
        '<text x="8" y="21" font-family="sans-serif" font-size="12" fill="#666666">Remote image blocked</text>' +
        '</svg>'
    );

    function api_was_ok(response)
    {
        return (
            response.meta.completed &&
            response.meta.json_ok &&
            response.meta.status === 200
        );
    }

    function show_api_error(response)
    {
        if (response && response.data && response.data.error_message)
        {
            alert(`${response.data.error_type || "Error"}: ${response.data.error_message}`);
        }
        else
        {
            alert("The request failed. See the console for details.");
            console.error(response);
        }
    }

    function format_addresses(addresses)
    {
        if (!addresses || addresses.length === 0)
        {
            return "";
        }
        return addresses.map(address =>
        {
            if (address.name && address.addr)
            {
                return `${address.name} <${address.addr}>`;
            }
            return address.name || address.addr || "";
        }).filter(value => value).join(", ");
    }

    class MessageReader
    {
        constructor(panel_element, options)
        {
            if (!panel_element)
            {
                throw new Error("MessageReader requires a panel element.");
            }
            options = options || {};

            this.panel_element = panel_element;
            this.on_read = options.on_read || null;

            this.subject_element = panel_element.querySelector("#reader_subject");
            this.meta_element = panel_element.querySelector("#reader_meta");
            this.attachments_element = panel_element.querySelector("#reader_attachments");
            this.iframe_element = panel_element.querySelector("#reader_iframe");
            this.plain_element = panel_element.querySelector("#reader_plain");
            this.headers_element = panel_element.querySelector("#reader_headers");
            this.html_button = panel_element.querySelector("#reader_html_button");
            this.text_button = panel_element.querySelector("#reader_text_button");
            this.images_button = panel_element.querySelector("#reader_images_button");
            this.headers_button = panel_element.querySelector("#reader_headers_button");
            this.new_tab_button = panel_element.querySelector("#reader_new_tab_button");
            this.spinner = new spinners.Spinner(
                panel_element.querySelector("#reader_loading_spinner")
            );

            this.current_message_id = null;
            this.message_body = null;
            this.request = null;
            this.mode = "text";
            this.showing_headers = false;
            this.headers_text = null;
            this.allow_images = false;
            this.resize_observer = null;

            const self = this;

            this.html_button.addEventListener("click", function()
            {
                self.mode = "html";
                self.showing_headers = false;
                self.render_body();
            });
            this.text_button.addEventListener("click", function()
            {
                self.mode = "text";
                self.showing_headers = false;
                self.render_body();
            });
            this.images_button.addEventListener("click", function()
            {
                self.allow_images = true;
                self.render_body();
            });
            this.headers_button.addEventListener("click", function()
            {
                self.toggle_headers();
            });
            this.iframe_element.addEventListener("load", function()
            {
                self.resize_iframe();
            });

            if (this.new_tab_button)
            {
                this.new_tab_button.addEventListener("click", function()
                {
                    MessageReader.open_in_new_tab(self.current_message_id);
                });
            }
        }

        clear()
        {
            this.current_message_id = null;
            this.message_body = null;
            this.mode = "text";
            this.showing_headers = false;
            this.headers_text = null;
            this.allow_images = false;

            if (this.request)
            {
                this.request.abort();
                this.request = null;
            }
            this.spinner.hide();
            this.subject_element.textContent = "";
            this.meta_element.textContent = "";
            common.delete_all_children(this.attachments_element);
            this.iframe_element.srcdoc = "";
            this.iframe_element.style.height = "";
            this.iframe_element.classList.add("hidden");
            this.plain_element.textContent = "";
            this.headers_element.textContent = "";
            this.plain_element.classList.add("hidden");
            this.headers_element.classList.add("hidden");
            this.html_button.classList.add("hidden");
            this.text_button.classList.add("hidden");
            this.images_button.classList.add("hidden");
            this.headers_button.classList.add("hidden");
            if (this.new_tab_button)
            {
                this.new_tab_button.classList.add("hidden");
            }
        }

        show_message(message_id, initial_subject)
        {
            message_id = String(message_id);
            if (this.current_message_id === message_id)
            {
                return;
            }
            this.current_message_id = message_id;
            this.message_body = null;
            this.allow_images = false;
            this.showing_headers = false;
            this.headers_text = null;

            this.subject_element.textContent = initial_subject || "";
            this.meta_element.textContent = "";
            common.delete_all_children(this.attachments_element);
            this.iframe_element.srcdoc = "";
            this.iframe_element.style.height = "";
            this.iframe_element.classList.add("hidden");
            this.plain_element.textContent = "";
            this.headers_element.textContent = "";
            this.plain_element.classList.add("hidden");
            this.headers_element.classList.add("hidden");
            this.html_button.classList.add("hidden");
            this.text_button.classList.add("hidden");
            this.images_button.classList.add("hidden");
            this.headers_button.classList.add("hidden");
            if (this.new_tab_button)
            {
                this.new_tab_button.classList.add("hidden");
            }
            this.spinner.show(150);

            if (this.request)
            {
                this.request.abort();
            }

            this.request = api.messages.get(message_id, (response) =>
            {
                if (!response.meta.completed)
                {
                    return;
                }
                if (message_id !== this.current_message_id)
                {
                    return;
                }
                this.spinner.hide();
                if (!api_was_ok(response))
                {
                    show_api_error(response);
                    return;
                }
                this.message_body = response.data;
                this.render_message(response.data);
                if (this.on_read)
                {
                    this.on_read(message_id, response.data);
                }
            });
        }

        render_message(body)
        {
            this.subject_element.textContent = body.subject || "(no subject)";

            const from = format_addresses(body.from);
            const to = format_addresses(body.to);
            const cc = format_addresses(body.cc);
            const date = common.format_timestamp_local(body.date_unix);
            let meta = "";
            if (from)
            {
                meta += `From: ${from}\n`;
            }
            if (to)
            {
                meta += `To: ${to}\n`;
            }
            if (cc)
            {
                meta += `Cc: ${cc}\n`;
            }
            if (date)
            {
                meta += `Date: ${date}`;
            }
            this.meta_element.textContent = meta.trim();
            this.meta_element.style.whiteSpace = "pre-wrap";

            common.delete_all_children(this.attachments_element);
            for (const attachment of body.attachments || [])
            {
                const link = document.createElement("a");
                link.href = `/message/${body.id}/part/${attachment.index}`;
                link.download = attachment.filename || "";
                const label = attachment.filename || `part ${attachment.index + 1}`;
                link.textContent = `${label} (${common.format_size(attachment.size)})`;
                link.title = attachment.content_type || "";
                this.attachments_element.appendChild(link);
            }

            this.html_button.classList.toggle("hidden", !body.html);
            this.text_button.classList.toggle("hidden", !body.text);
            this.images_button.classList.toggle("hidden", !body.remote_content);
            this.headers_button.classList.remove("hidden");
            if (this.new_tab_button)
            {
                this.new_tab_button.classList.remove("hidden");
            }

            this.mode = body.text ? "text" : "html";
            this.showing_headers = false;
            this.allow_images = false;

            this.render_body();
        }

        render_body()
        {
            if (!this.message_body)
            {
                return;
            }
            const body = this.message_body;

            this.html_button.classList.toggle("bold", this.mode === "html" && !this.showing_headers);
            this.text_button.classList.toggle("bold", this.mode === "text" && !this.showing_headers);
            if (this.allow_images || !body.remote_content || this.mode !== "html")
            {
                this.images_button.classList.add("hidden");
            }
            else
            {
                this.images_button.classList.remove("hidden");
            }
            this.headers_button.textContent = this.showing_headers ? "Message" : "Headers";

            if (this.showing_headers)
            {
                this.plain_element.classList.add("hidden");
                this.iframe_element.classList.add("hidden");
                this.headers_element.classList.remove("hidden");
                this.headers_element.textContent = this.headers_text || "Loading headers...";
                return;
            }

            this.headers_element.classList.add("hidden");

            if (this.mode === "text" || !body.html)
            {
                this.iframe_element.classList.add("hidden");
                this.plain_element.classList.remove("hidden");
                this.plain_element.textContent = body.text || "(no text body)";
                return;
            }

            this.plain_element.classList.add("hidden");
            this.iframe_element.classList.remove("hidden");
            this.render_html_iframe(body);
        }

        render_html_iframe(body)
        {
            const doc = new DOMParser().parseFromString(body.html || "", "text/html");
            const inline_images = body.inline_images || {};

            for (const image of doc.querySelectorAll("img"))
            {
                let src = image.getAttribute("src");
                if (src && src.toLowerCase().startsWith("cid:"))
                {
                    let cid = src.slice(4).replace(/^<|>$/g, "");
                    let part_index = inline_images[cid];
                    if (part_index === undefined)
                    {
                        try
                        {
                            part_index = inline_images[decodeURIComponent(cid)];
                        }
                        catch (exc)
                        {
                            part_index = undefined;
                        }
                    }
                    if (part_index !== undefined)
                    {
                        image.setAttribute("src", `/message/${body.id}/part/${part_index}`);
                        src = image.getAttribute("src");
                    }
                }
            }

            if (!this.allow_images)
            {
                for (const element of doc.querySelectorAll("img, source, video, audio"))
                {
                    const src = element.getAttribute("src");
                    if (src && /^(https?:)?\/\//i.test(src))
                    {
                        if (element.tagName === "IMG")
                        {
                            element.setAttribute("data-blocked-src", src);
                            element.setAttribute("src", BLOCKED_IMAGE);
                        }
                        else
                        {
                            element.removeAttribute("src");
                        }
                    }
                    element.removeAttribute("srcset");
                    element.removeAttribute("poster");
                }
                for (const element of doc.querySelectorAll("[style]"))
                {
                    const style = element.getAttribute("style") || "";
                    if (/url\(\s*['"]?(https?:)?\/\//i.test(style))
                    {
                        element.removeAttribute("style");
                    }
                }
            }

            const img_sources = this.allow_images ? "data: 'self' https: http:" : "data: 'self'";
            const media_sources = this.allow_images ? "data: 'self' https: http:" : "'none'";
            const csp = [
                "default-src 'none'",
                "img-src " + img_sources,
                "style-src 'unsafe-inline'",
                "font-src 'none'",
                "media-src " + media_sources,
                "object-src 'none'",
                "base-uri 'none'",
            ].join("; ") + ";";

            const inner = (doc.head ? doc.head.innerHTML : "") + (doc.body ? doc.body.innerHTML : "");
            const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
html, body
{
    margin: 0;
    padding: 0;
    background: #fff;
    color: #111;
}
body
{
    font-family: sans-serif;
    font-size: 10pt;
    overflow-wrap: break-word;
    padding: 8px;
}
img
{
    max-width: 100%;
    height: auto;
}
table
{
    max-width: 100%;
}
a
{
    color: #0044cc;
}
</style>
</head>
<body>${inner}</body>
</html>`;
            this.iframe_element.srcdoc = html;
        }

        resize_iframe()
        {
            const doc = this.iframe_element.contentDocument;
            if (!doc || !doc.body)
            {
                return;
            }
            const height = Math.max(200, Math.min(doc.body.scrollHeight + 24, 4000));
            this.iframe_element.style.height = `${height}px`;

            if (this.resize_observer)
            {
                this.resize_observer.disconnect();
                this.resize_observer = null;
            }
            if (window.ResizeObserver)
            {
                this.resize_observer = new ResizeObserver(() =>
                {
                    const height = Math.max(200, Math.min(doc.body.scrollHeight + 24, 4000));
                    this.iframe_element.style.height = `${height}px`;
                });
                this.resize_observer.observe(doc.body);
            }
        }

        toggle_headers()
        {
            if (this.showing_headers)
            {
                this.showing_headers = false;
                this.render_body();
                return;
            }
            if (this.headers_text !== null)
            {
                this.showing_headers = true;
                this.render_body();
                return;
            }
            const message_id = this.current_message_id;
            api.messages.get_headers(message_id, (response) =>
            {
                if (this.current_message_id !== message_id)
                {
                    return;
                }
                if (!response.meta.completed || response.meta.status !== 200)
                {
                    show_api_error(response);
                    return;
                }
                this.headers_text = response.text || "";
                this.showing_headers = true;
                this.render_body();
            });
        }
    }

    MessageReader.open_in_new_tab = function(message_id)
    {
        if (message_id === null || message_id === undefined || message_id === "")
        {
            return;
        }
        window.open(`/message/${encodeURIComponent(message_id)}`, "_blank");
    };

    return MessageReader;
})();
