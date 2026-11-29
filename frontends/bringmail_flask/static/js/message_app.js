"use strict";

function mark_message_read(message_id, body)
{
    if (body && body.seen)
    {
        return;
    }
    api.messages.set_seen(message_id, true, function(response)
    {
        if (!response.meta.completed || !response.meta.json_ok || response.meta.status !== 200)
        {
            console.warn("Could not mark message as read on the server.");
        }
    });
}

function on_pageload()
{
    const message_id = document.body.dataset.messageId;
    const reader = new MessageReader(
        document.getElementById("reader"),
        {on_read: mark_message_read}
    );
    reader.show_message(message_id, document.body.dataset.messageSubject);
}

document.addEventListener("DOMContentLoaded", on_pageload);
