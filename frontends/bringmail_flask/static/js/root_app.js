"use strict";

const MESSAGE_PAGE_SIZE = 100;

// merge_messages re-reads everything down to the oldest row on screen, which
// can be more than one page after scrolling. It reads in chunks of this many,
// which must not exceed the server's MAX_PAGE_SIZE.
const MESSAGE_WINDOW_PAGE_SIZE = 1000;

// The user counts as away once the tab has been hidden this long, or once the
// page has had no pointer, wheel, or key input for this long. While away, a
// background merge may move rows; while active it may only change rows in
// place. See merge_messages.
const AWAY_HIDDEN_MS = 60 * 1000;
const AWAY_IDLE_MS = 5 * 60 * 1000;
// Sync events often arrive in bursts, one per folder. Wait this long after the
// last one before re-reading the list.
const BACKGROUND_MERGE_DELAY_MS = 1000;

// While the user is active, a change that would move rows on screen is first
// announced where it will happen, for this long. See SHIFT WARNINGS.
const SHIFT_WARNING_MS = 3000;
// Changes found within this long of a warning starting join it, so a burst of
// mail moves the list once. Later ones wait for the next warning.
const SHIFT_WARNING_JOIN_MS = 1500;
// When the warning ends while the pointer is moving over the list or a button
// is held, wait until it settles, but no longer than this.
const SHIFT_POINTER_SETTLE_MS = 600;
const SHIFT_POINTER_WAIT_MAX_MS = 10000;
// How long a row takes to open or close.
const SHIFT_ANIMATION_MS = 200;
// Clicks in the message list are ignored while rows move and for this long
// after, so a click aimed at one row cannot land on the row that slid under it.
const SHIFT_CLICK_GUARD_MS = 500;

// A deleted row fades for this long, then closes. Every delete restarts the
// count for all fading rows, so nothing moves until the user stops deleting.
// See DELETION FADING.
const DELETE_FADE_MS = 3000;

// Browser tab title when every account is read; when any account has unread
// messages the total across all accounts is appended in parentheses.
const BASE_TAB_TITLE = "BringMail";

// Clicking the already-selected account or folder reloads the message list,
// but a rapid second click (for example the second half of a double-click)
// must not trigger a second request.
const RESELECTION_NOOP_MS = 500;

// The backend broadcasts an SSE keepalive every 60 seconds. If none arrives
// for this long, the event stream is treated as disconnected even though the
// browser may still be holding it open.
const SSE_KEEPALIVE_TIMEOUT_MS = 90000;
// If no keepalive arrives for this long, the event stream is closed and opened
// again, in case the browser has given up on it or is holding a dead one.
const SSE_WATCHDOG_MS = 120000;

let accounts_element = null;
let messages_element = null;
let filter_input = null;
let accounts_spinner = null;
let news_spinner = null;
let messages_loading = false;
let messages_request_serial = 0;

let reader = null;

let context_menu = null;
let context_title = null;
let context_refresh_button = null;
let context_retry_pending_button = null;
let context_discard_pending_button = null;
let context_settings_link = null;
let context_target = null;

let message_context_menu = null;
let message_context_title = null;
let message_context_read_button = null;
let message_context_unread_button = null;
let message_context_delete_button = null;
let message_context_restore_button = null;
let message_context_move_list = null;
let message_context_ids = [];

let drag_message_ids = [];
let drag_source_account_ids = new Set();

// Reordering the account tree uses the same panel-level drag events as moving
// messages into folders. drag_account_id is non-null only while an account
// header is being dragged, which keeps the two drags separate.
let drag_account_id = null;
let account_drop_target = null;
let account_drop_before = false;
let suppress_account_click_until = 0;

let accounts_data = [];
let active_kind = null;
let active_id = null;
let active_account_id = null;
let active_folder_id = null;
let last_selection_key = null;
let last_selection_time = 0;

let messages_data = [];
let messages_rendered = 0;
let messages_has_more = false;
let selected_ids = new Set();
// The message a range selection started from. Shift-click and Shift-Arrow
// keep it fixed so reversing direction contracts the range.
let selection_anchor_id = null;
// The moving end of the selection. Shift-Arrow moves this cursor and rebuilds
// the range between the anchor and the cursor.
let selection_cursor_id = null;
// Message ids that were trashed from this view and are still shown in place
// with the strikethrough class, which is while they fade. See DELETION FADING.
let trashed_ids = new Set();
// The rows fading out after a delete, as message id -> when the fade started,
// and the timer that removes them.
let fading_ids = new Map();
let deletion_timer = null;
// Messages removed optimistically after a queued move out of this view, as
// message id -> {account_id, target_folder_id, view_key}. The server keeps
// the message in its source folder until the outbox sends the move, so merges
// must not trust that stale membership and bring the row back. See PENDING
// MOVE DEPARTURES.
let pending_move_departures = new Map();
let pending_move_departure_serial = 0;
// The (date_unix, id) of the oldest message the server has returned for this
// view, which is where the next page starts. It is kept apart from
// messages_data because messages the user has deleted are left out of the list.
let messages_page_cursor = null;
let messages_request = null;

let sse = null;
let sse_watchdog_timeout = null;
// True once the event stream has dropped or been restarted, until it opens
// again. Events sent in that gap are lost, so the page has to catch up.
let sse_needs_resync = false;
let sse_keepalive_timeout = null;
let dynamic_filter_timeout = null;
let accounts_reload_timeout = null;
let status_text_element = null;
let status_detail_element = null;
let status_timestamp_element = null;
let status_spinner = null;
let refresh_status = null;
let server_connected = true;

let last_interaction_time = Date.now();
let hidden_since = null;
let background_merge_timeout = null;

// The warning in progress, or null. See SHIFT WARNINGS.
let shift_warning = null;
let click_guard_until = 0;
let pointer_down = false;
let last_list_pointer_move = 0;


////////////////////////////////////////////////////////////////////////////////////////////////////
// SMALL HELPERS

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

function find_account(account_id)
{
    return accounts_data.find(account => String(account.id) === String(account_id)) || null;
}

function find_folder(folder_id)
{
    for (const account of accounts_data)
    {
        for (const folder of account.folders)
        {
            if (String(folder.id) === String(folder_id))
            {
                return folder;
            }
        }
    }
    return null;
}

function find_message(message_id)
{
    return messages_data.find(message => String(message.id) === String(message_id)) || null;
}

function message_row(message_id)
{
    return messages_element.querySelector(`.message[data-id="${message_id}"]`);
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

function set_unread_span(element, count)
{
    if (!element)
    {
        return;
    }
    count = Math.max(0, count || 0);
    element.textContent = count;
    if (count === 0)
    {
        element.classList.add("hidden");
    }
    else
    {
        element.classList.remove("hidden");
    }
}

function update_tab_title(total_unread)
{
    const count = Math.max(0, total_unread || 0);
    document.title = count > 0 ? `(${count}) ${BASE_TAB_TITLE}` : BASE_TAB_TITLE;
}

function account_icon(account)
{
    if (account && account.offline)
    {
        return "💾";
    }
    return "📮";
}

function folder_icon(folder)
{
    const icons = {
        "\\Inbox": "📥",
        "\\Sent": "📤",
        "\\Drafts": "📝",
        "\\Trash": "🗑",
        "\\Junk": "⚠",
        "\\Archive": "🗄",
    };
    return icons[folder.special_use] || "📁";
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// ACCOUNTS TREE

function load_accounts(callback)
{
    accounts_spinner.show(100);
    api.accounts.get_accounts(function(response)
    {
        accounts_spinner.hide();
        if (!api_was_ok(response))
        {
            show_api_error(response);
            return;
        }
        accounts_data = response.data;
        render_accounts();
        if (callback)
        {
            callback();
        }
    });
}

function render_accounts()
{
    // A background refresh can rebuild this tree in the middle of a drag. Drop
    // the drag state so the new rows are not tied to detached elements.
    clear_account_drag_state();
    common.delete_all_children(accounts_element);

    const all_div = document.createElement("div");
    all_div.classList.add("account", "all_accounts");
    const all_header = document.createElement("div");
    all_header.classList.add("account_header", "all_accounts_header");
    all_header.dataset.allAccounts = "1";

    const all_icon = document.createElement("span");
    all_icon.classList.add("icon");
    all_icon.textContent = "📬";
    all_header.appendChild(all_icon);

    const all_title = document.createElement("span");
    all_title.classList.add("title");
    all_title.textContent = "All accounts";
    all_header.appendChild(all_title);

    const all_unread = document.createElement("span");
    all_unread.classList.add("unread_count");
    all_unread.dataset.allAccountsUnread = "1";
    all_header.appendChild(all_unread);

    all_header.addEventListener("click", function()
    {
        select_all_accounts();
    });
    all_div.appendChild(all_header);
    accounts_element.appendChild(all_div);

    for (const account of accounts_data)
    {
        const account_div = document.createElement("div");
        account_div.classList.add("account");
        account_div.dataset.accountId = account.id;
        if (localStorage.getItem(`bringmail_collapse_${account.id}`))
        {
            account_div.classList.add("collapsed");
        }

        const header = document.createElement("div");
        header.classList.add("account_header");
        header.dataset.accountId = account.id;
        header.draggable = true;

        const toggle = document.createElement("button");
        toggle.type = "button";
        toggle.classList.add("collapse_toggle");
        toggle.addEventListener("click", function(event)
        {
            event.stopPropagation();
            toggle_account_collapsed(account_div, account.id);
        });
        toggle.addEventListener("dblclick", function(event)
        {
            event.stopPropagation();
        });
        header.appendChild(toggle);

        const icon = document.createElement("span");
        icon.classList.add("icon");
        icon.textContent = account_icon(account);
        header.appendChild(icon);

        const title = document.createElement("span");
        title.classList.add("title");
        title.textContent = account.display_name;
        if (account.last_refresh_error)
        {
            title.classList.add("refresh_error");
            title.title = account.last_refresh_error;
        }
        header.appendChild(title);

        const unread = document.createElement("span");
        unread.classList.add("unread_count");
        unread.dataset.accountUnread = account.id;
        set_unread_span(unread, account.unread_count);
        header.appendChild(unread);

        const pending = document.createElement("span");
        pending.classList.add("pending_count");
        const pending_total = (account.pending_count || 0) + (account.conflict_count || 0);
        pending.classList.toggle("hidden", pending_total === 0);
        if (pending_total > 0)
        {
            if (account.conflict_count)
            {
                pending.classList.add("pending_conflict");
                pending.textContent = `!${account.conflict_count}`;
                pending.title = `${account.conflict_count} action(s) could not be synced. Right-click the account for queue actions.`;
            }
            else
            {
                pending.classList.add("pending_waiting");
                pending.textContent = `↑${account.pending_count}`;
                pending.title = `${account.pending_count} action(s) waiting to sync. Right-click the account for queue actions.`;
            }
        }
        header.appendChild(pending);

        header.addEventListener("click", function()
        {
            // The click that can follow a drag that never left its origin must
            // not move the selection to the account the user just grabbed.
            if (Date.now() < suppress_account_click_until)
            {
                return;
            }
            select_account(account.id);
        });
        header.addEventListener("dblclick", function(event)
        {
            event.stopPropagation();
            toggle_account_collapsed(account_div, account.id);
        });
        header.addEventListener("contextmenu", function(event)
        {
            show_account_contextmenu(event, "account", account.id, account.id, account.display_name);
        });
        header.addEventListener("dragstart", on_account_dragstart);
        header.addEventListener("dragend", on_account_dragend);

        account_div.appendChild(header);
        update_collapse_toggle(account_div);

        const folders_div = document.createElement("div");
        folders_div.classList.add("folders");
        for (const folder of account.folders)
        {
            const folder_div = document.createElement("div");
            folder_div.classList.add("folder");
            folder_div.dataset.folderId = folder.id;
            folder_div.dataset.accountId = account.id;
            folder_div.style.paddingLeft = `${4 + (folder.depth || 0) * 14}px`;

            const folder_icon_element = document.createElement("span");
            folder_icon_element.classList.add("icon");
            folder_icon_element.textContent = folder_icon(folder);
            folder_div.appendChild(folder_icon_element);

            const folder_title = document.createElement("span");
            folder_title.classList.add("title");
            folder_title.textContent = folder.display_name;
            if (folder.last_sync_error)
            {
                folder_title.classList.add("refresh_error");
                folder_title.title = folder.last_sync_error;
            }
            folder_div.appendChild(folder_title);

            const folder_unread = document.createElement("span");
            folder_unread.classList.add("unread_count");
            folder_unread.dataset.folderUnread = folder.id;
            set_unread_span(folder_unread, folder.unread_count);
            folder_div.appendChild(folder_unread);

            folder_div.addEventListener("click", function(event)
            {
                event.stopPropagation();
                select_folder(folder.id);
            });
            folder_div.addEventListener("contextmenu", function(event)
            {
                show_account_contextmenu(event, "folder", folder.id, account.id, folder.display_name);
            });

            folders_div.appendChild(folder_div);
        }
        account_div.appendChild(folders_div);
        accounts_element.appendChild(account_div);
    }

    update_active_classes();
    update_unread_displays();
}

function retry_pending_actions(account_id)
{
    api.accounts.flush(account_id, function(response)
    {
        if (!api_was_ok(response))
        {
            show_api_error(response);
        }
    });
}

function discard_pending_actions(account_id)
{
    const account = find_account(account_id);
    if (!account)
    {
        return;
    }
    const total = (account.pending_count || 0) + (account.conflict_count || 0);
    if (total === 0)
    {
        return;
    }
    const name = account.display_name || account.label || `Account ${account_id}`;
    const message = (
        `Discard ${total} pending action(s) for ${name}? ` +
        `The local changes will be reverted and the actions will not be sent.`
    );
    if (!window.confirm(message))
    {
        return;
    }
    api.pending.discard_all(account_id, function(response)
    {
        if (!api_was_ok(response))
        {
            show_api_error(response);
        }
    });
}

function update_collapse_toggle(account_div)
{
    const toggle = account_div.querySelector(".collapse_toggle");
    if (!toggle)
    {
        return;
    }
    const collapsed = account_div.classList.contains("collapsed");
    toggle.textContent = collapsed ? "▸" : "▾";
    toggle.title = collapsed ? "Expand account" : "Collapse account";
    toggle.setAttribute("aria-expanded", String(!collapsed));
}

function toggle_account_collapsed(account_div, account_id)
{
    if (account_div.classList.contains("collapsed"))
    {
        account_div.classList.remove("collapsed");
        localStorage.removeItem(`bringmail_collapse_${account_id}`);
    }
    else
    {
        account_div.classList.add("collapsed");
        localStorage.setItem(`bringmail_collapse_${account_id}`, "1");
    }
    update_collapse_toggle(account_div);
}

function update_unread_displays()
{
    let total_unread = 0;
    for (const account of accounts_data)
    {
        total_unread += account.unread_count || 0;
        const account_span = accounts_element.querySelector(`[data-account-unread="${account.id}"]`);
        set_unread_span(account_span, account.unread_count);
        for (const folder of account.folders)
        {
            const folder_span = accounts_element.querySelector(`[data-folder-unread="${folder.id}"]`);
            set_unread_span(folder_span, folder.unread_count);
        }
    }
    const all_span = accounts_element.querySelector("[data-all-accounts-unread]");
    set_unread_span(all_span, total_unread);
    update_tab_title(total_unread);
}

function folder_in_account_view(folder, account)
{
    const root_names = new Set([
        "INBOX", "SENT", "SENT ITEMS", "SENT MAIL", "SENT MESSAGES",
    ]);
    const roots = account.folders.filter(item =>
    {
        if (item.special_use === "\\Inbox" || item.special_use === "\\Sent")
        {
            return true;
        }
        const name = (item.name || "").split(/[./]/).pop().toUpperCase();
        return root_names.has(name);
    });
    for (const root of roots)
    {
        if (String(root.id) === String(folder.id))
        {
            return true;
        }
        const delimiter = root.delimiter || folder.delimiter;
        if (delimiter && String(folder.name).startsWith(root.name + delimiter))
        {
            return true;
        }
    }
    return false;
}

function folder_in_active_view(folder_id)
{
    const folder = find_folder(folder_id);
    if (!folder)
    {
        return false;
    }
    if (active_kind === "folder")
    {
        return String(folder.id) === String(active_folder_id);
    }
    if (active_kind === "account")
    {
        const account = find_account(active_account_id);
        return Boolean(account && folder_in_account_view(folder, account));
    }
    if (active_kind === "all")
    {
        for (const account of accounts_data)
        {
            if (folder_in_account_view(folder, account))
            {
                return true;
            }
        }
    }
    return false;
}

function current_view_key()
{
    return `${active_kind}:${active_id}`;
}

function adjust_unread(folder_id, delta)
{
    for (const account of accounts_data)
    {
        const folder = account.folders.find(item => String(item.id) === String(folder_id));
        if (!folder)
        {
            continue;
        }
        folder.unread_count = Math.max(0, (folder.unread_count || 0) + delta);
        if (folder_in_account_view(folder, account))
        {
            account.unread_count = Math.max(0, (account.unread_count || 0) + delta);
        }
        update_unread_displays();
        return;
    }
}

function update_active_classes()
{
    for (const account_div of accounts_element.querySelectorAll(".account"))
    {
        account_div.classList.toggle(
            "active",
            String(account_div.dataset.accountId) === String(active_account_id)
        );
    }
    const all_div = accounts_element.querySelector(".all_accounts");
    if (all_div)
    {
        all_div.classList.toggle("active", active_kind === "all");
    }
    for (const folder_div of accounts_element.querySelectorAll(".folder"))
    {
        folder_div.classList.toggle(
            "active",
            active_kind === "folder" && String(folder_div.dataset.folderId) === String(active_id)
        );
    }
}

function is_duplicate_selection(kind, id)
{
    const key = `${kind}:${id}`;
    const now = Date.now();
    const is_active_view = (
        kind === active_kind &&
        String(id) === String(active_id)
    );
    const is_duplicate = (
        is_active_view &&
        key === last_selection_key &&
        (now - last_selection_time) < RESELECTION_NOOP_MS
    );
    last_selection_key = key;
    last_selection_time = now;
    return is_duplicate;
}

function select_all_accounts()
{
    if (is_duplicate_selection("all", "all"))
    {
        return;
    }
    active_kind = "all";
    active_id = "all";
    active_account_id = null;
    active_folder_id = null;
    history.replaceState(null, "", "/all");

    update_active_classes();
    load_messages(true);
}

function select_account(account_id)
{
    const account = find_account(account_id);
    if (!account)
    {
        return;
    }
    if (is_duplicate_selection("account", account.id))
    {
        return;
    }
    active_kind = "account";
    active_id = account.id;
    active_account_id = account.id;
    active_folder_id = null;
    history.replaceState(null, "", `/account/${account.id}`);

    update_active_classes();
    load_messages(true);
}

function select_folder(folder_id)
{
    const folder = find_folder(folder_id);
    if (!folder)
    {
        return;
    }
    if (!folder.selectable)
    {
        return;
    }
    if (is_duplicate_selection("folder", folder.id))
    {
        return;
    }
    active_kind = "folder";
    active_id = folder.id;
    active_account_id = folder.account_id;
    active_folder_id = folder.id;
    history.replaceState(null, "", `/folder/${folder.id}`);

    const account_div = accounts_element.querySelector(`.account[data-account-id="${folder.account_id}"]`);
    if (account_div && account_div.classList.contains("collapsed"))
    {
        toggle_account_collapsed(account_div, folder.account_id);
    }

    update_active_classes();
    load_messages(true);
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// MESSAGE LIST

function load_messages(reset)
{
    if (active_kind === null || active_id === null)
    {
        return;
    }
    if (!reset && messages_loading)
    {
        return;
    }
    const departure_serial = pending_move_departure_serial;
    if (reset)
    {
        messages_data = [];
        messages_rendered = 0;
        messages_has_more = false;
        selected_ids = new Set();
        selection_anchor_id = null;
        selection_cursor_id = null;
        trashed_ids = new Set();
        fading_ids = new Map();
        clearTimeout(deletion_timer);
        messages_page_cursor = null;
        cancel_shift_warning();
        common.delete_all_children(messages_element);
        messages_element.scrollTop = 0;
        reader.clear();
    }

    const parameters = {limit: MESSAGE_PAGE_SIZE};
    if (!reset && messages_page_cursor !== null)
    {
        parameters.before_date = messages_page_cursor.date_unix;
        parameters.before_id = messages_page_cursor.id;
    }

    const serial = ++messages_request_serial;
    messages_loading = true;
    if (messages_request)
    {
        messages_request.abort();
    }
    news_spinner.show(100);

    function callback(response)
    {
        if (serial !== messages_request_serial)
        {
            return;
        }
        messages_loading = false;
        news_spinner.hide();
        if (!response.meta.completed)
        {
            return;
        }
        if (!api_was_ok(response))
        {
            show_api_error(response);
            return;
        }
        const data = response.data;
        if (reset)
        {
            messages_data = [];
            messages_rendered = 0;
        }
        if (data.messages.length)
        {
            const last = data.messages[data.messages.length - 1];
            messages_page_cursor = {date_unix: last.date_unix, id: last.id};
        }
        reconcile_pending_move_departures_from_fresh(
            data.messages,
            departure_serial,
            false
        );
        messages_data.push(...data.messages.filter(function(message)
        {
            return (
                !is_pending_delete(message) &&
                !message_is_hidden_by_pending_move(message)
            );
        }));
        messages_has_more = data.has_more;
        render_messages(reset);
        setTimeout(maybe_load_more_messages, 0);
    }

    messages_request = request_messages(parameters, callback);
}

// Request one page of the active view's messages. Returns the request so the
// caller can abort it, or null when no view is active.
function request_messages(parameters, callback)
{
    if (active_kind === "folder")
    {
        return api.folders.get_messages(active_id, parameters, callback);
    }
    if (active_kind === "account")
    {
        return api.accounts.get_messages(active_id, parameters, callback);
    }
    if (active_kind === "all")
    {
        return api.accounts.get_all_messages(parameters, callback);
    }
    return null;
}

function maybe_load_more_messages()
{
    if (
        active_kind === null ||
        !messages_has_more ||
        messages_loading
    )
    {
        return;
    }
    const remaining = (
        messages_element.scrollHeight -
        messages_element.scrollTop -
        messages_element.clientHeight
    );
    if (remaining <= 300)
    {
        load_messages(false);
    }
}

// Messages arrive newest first, so the messages of one calendar day are
// contiguous. A separator is emitted only for the first message of each day.
function message_day_key(message)
{
    if (message.date_unix === null || message.date_unix === undefined)
    {
        return null;
    }
    const date = new Date(message.date_unix * 1000);
    return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function create_date_header(message)
{
    const header = document.createElement("div");
    header.classList.add("date_header");
    // The merge reuses an existing separator for the same day instead of
    // replacing it.
    header.dataset.day = message_day_key(message);
    header.textContent = new Date(message.date_unix * 1000).toLocaleDateString(
        undefined,
        {
            weekday: "short",
            year: "numeric",
            month: "short",
            day: "numeric",
        }
    );
    return header;
}

function create_message_row(message)
{
    const row = document.createElement("div");
    row.classList.add("message");
    row.dataset.id = message.id;
    row.dataset.folderId = message.folder_id;
    row.dataset.accountId = message.account_id;
    row.dataset.date = message.date_unix;
    row.draggable = true;
    if (!message.seen)
    {
        row.classList.add("unread");
    }
    if (trashed_ids.has(String(message.id)) || message.local_deleted)
    {
        row.classList.add("trashed");
    }
    if (fading_ids.has(String(message.id)))
    {
        // A merge can rebuild a fading row, for example when the server's copy
        // picks up the queued delete. Resume the fade where it was instead of
        // starting it again from the top.
        const elapsed = Date.now() - fading_ids.get(String(message.id));
        row.style.animationDelay = `-${Math.max(0, elapsed)}ms`;
        row.classList.add("fading");
    }
    if (message.gone)
    {
        // The message left this view on the server while the user was active.
        // The row stays until they are away so the list does not shift, but it
        // can no longer be acted on.
        row.classList.add("gone");
    }
    if (message.pending)
    {
        row.classList.add("pending");
        if (message.pending.state === "conflicted" || message.pending.state === "failed")
        {
            row.classList.add("pending_conflict");
        }
    }
    if (selected_ids.has(String(message.id)))
    {
        row.classList.add("message_selected");
    }

    const read_indicator = document.createElement("button");
    read_indicator.type = "button";
    read_indicator.classList.add("read_indicator");
    read_indicator.title = message.seen ? "Mark unread" : "Mark read";
    read_indicator.setAttribute("aria-label", read_indicator.title);
    row.appendChild(read_indicator);

    const from = document.createElement("span");
    from.classList.add("from");
    from.textContent = message.from_display || "";
    from.title = format_addresses(message.from);
    row.appendChild(from);

    const subject = document.createElement("span");
    subject.classList.add("subject");
    subject.textContent = message.subject || "(no subject)";
    subject.title = message.snippet || "";
    row.appendChild(subject);

    const attachment = document.createElement("span");
    attachment.classList.add("attachment");
    attachment.textContent = message.has_attachments ? "📎" : "";
    row.appendChild(attachment);

    const pending = document.createElement("span");
    pending.classList.add("pending_badge");
    if (message.pending)
    {
        const conflicted = (
            message.pending.state === "conflicted" ||
            message.pending.state === "failed"
        );
        pending.textContent = conflicted ? "!" : "↑";
        pending.title = conflicted
            ? `${message.pending.label || "Action"} could not be synced (${message.pending.state}).`
            : `${message.pending.label || "Action"} waiting to sync.`;
        if (conflicted)
        {
            pending.classList.add("pending_conflict");
        }
    }
    row.appendChild(pending);

    const date = document.createElement("span");
    date.classList.add("date");
    date.textContent = common.format_timestamp_local(message.date_unix);
    row.appendChild(date);

    const delete_button = document.createElement("button");
    delete_button.type = "button";
    delete_button.classList.add("delete_button");
    delete_button.title = "Delete message";
    delete_button.setAttribute("aria-label", "Delete message");
    row.appendChild(delete_button);

    return row;
}

function render_messages(reset)
{
    if (reset)
    {
        common.delete_all_children(messages_element);
        messages_rendered = 0;
    }
    const fragment = document.createDocumentFragment();
    // When more messages are appended, the first new row must be compared
    // against the last row that is already on screen so a day that straddles
    // two pages does not get a second separator.
    let previous_day = null;
    if (messages_rendered > 0)
    {
        previous_day = message_day_key(messages_data[messages_rendered - 1]);
    }
    for (let index = messages_rendered; index < messages_data.length; index += 1)
    {
        const message = messages_data[index];
        const day = message_day_key(message);
        if (day !== null && day !== previous_day)
        {
            fragment.appendChild(create_date_header(message));
        }
        previous_day = day;
        fragment.appendChild(create_message_row(message));
    }
    messages_element.appendChild(fragment);
    messages_rendered = messages_data.length;

    if (messages_data.length === 0)
    {
        messages_element.appendChild(create_empty_message());
    }

    apply_filter();
}

function create_empty_message()
{
    const empty = document.createElement("div");
    empty.classList.add("empty_message");
    empty.textContent = "No messages in this view.";
    return empty;
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// MESSAGE LIST MERGE
//
// merge_messages brings the list on screen up to date without the reset that
// load_messages(true) does. It re-reads every message from the newest one down
// to the oldest row already shown, then inserts new rows, repaints changed
// rows, and removes rows that are gone, matching rows by message id. The
// selection, the reader, and the scroll position survive.
//
// UI contract: rows must not move under the user without warning. A merge
// after a background sync applies changes that leave every row where it is
// (read state, pending badges, marking rows whose message has left the view as
// gone) at once. While the user is active, new messages and gone rows then
// move after a visible warning (see SHIFT WARNINGS); while the user is away
// everything is applied at once (see is_user_away). Rows the user deletes
// fade and close on their own timer (see DELETION FADING).
//
// Clicking the active account or folder is still the manual full reload and
// goes through load_messages(true).

// Messages are ordered newest first by (date_unix, id), matching the server's
// ORDER BY date_unix DESC, id DESC. A missing date sorts last, as NULL does.
function compare_messages_newest_first(a, b)
{
    const a_date = (a.date_unix === null || a.date_unix === undefined) ? -Infinity : Number(a.date_unix);
    const b_date = (b.date_unix === null || b.date_unix === undefined) ? -Infinity : Number(b.date_unix);
    if (a_date !== b_date)
    {
        return (a_date > b_date) ? -1 : 1;
    }
    return Number(b.id) - Number(a.id);
}

// A message the user deleted whose delete is waiting to reach the mail server.
// BringMail already treats it as deleted, so it is left out of the list. A
// delete that failed or conflicted shows again, with its badge.
function is_pending_delete(message)
{
    if (!message.local_deleted)
    {
        return false;
    }
    const state = message.pending ? message.pending.state : null;
    return !(state === "conflicted" || state === "failed");
}

// PENDING MOVE DEPARTURES
//
// A same-account move is queued without changing the message's folder. The
// row leaves the source view immediately, so a merge before the outbox flush
// would see that unchanged membership and treat the row as newly arrived.
// pending_move_departures remembers rows removed from this view. The
// departure metadata in message.pending also covers a page reload.

function record_pending_move_departures(message_ids, target_folder_id)
{
    const view_key = current_view_key();
    for (const message_id of message_ids)
    {
        const message = find_message(message_id);
        if (!message)
        {
            continue;
        }
        pending_move_departure_serial += 1;
        pending_move_departures.set(String(message_id), {
            account_id: message.account_id,
            target_folder_id: target_folder_id,
            view_key: view_key,
            serial: pending_move_departure_serial,
        });
    }
}

function reconcile_pending_move_departures_from_fresh(
    fresh_messages,
    observed_serial,
    clear_absent
)
{
    if (pending_move_departures.size === 0)
    {
        return;
    }
    const fresh_by_id = new Map(
        fresh_messages.map(message => [String(message.id), message])
    );
    const view_key = current_view_key();
    for (const [message_id, departure] of Array.from(pending_move_departures))
    {
        if (
            departure.view_key !== view_key ||
            departure.serial > observed_serial
        )
        {
            continue;
        }
        const message = fresh_by_id.get(message_id);
        if (!message)
        {
            // Absence from a merge is only meaningful for the view that
            // removed the row. Other views do not include its source folder.
            if (clear_absent)
            {
                pending_move_departures.delete(message_id);
            }
            continue;
        }

        const pending = message.pending;
        if (
            pending &&
            pending.departure &&
            pending.departure.operation === "move"
        )
        {
            if (folder_in_active_view(pending.departure.target_folder_id))
            {
                pending_move_departures.delete(message_id);
                continue;
            }
            departure.target_folder_id = pending.departure.target_folder_id;
            continue;
        }

        // This response was requested after the departure was recorded, so
        // the server had already seen the move. The message is still listed
        // and no longer has a pending move: it was discarded, its move failed
        // or conflicted, or another operation superseded it. A response that
        // predates the departure is skipped above.
        pending_move_departures.delete(message_id);
    }
}

function pending_move_leaves_view(message)
{
    const pending = message.pending;
    if (!pending || !pending.departure)
    {
        return false;
    }
    const departure = pending.departure;
    if (departure.operation !== "move")
    {
        return false;
    }
    return !folder_in_active_view(departure.target_folder_id);
}

function message_is_hidden_by_pending_move(message)
{
    const message_id = String(message.id);
    const local_departure = pending_move_departures.get(message_id);

    if (pending_move_leaves_view(message))
    {
        return true;
    }

    if (!local_departure || local_departure.view_key !== current_view_key())
    {
        return false;
    }

    return !folder_in_active_view(local_departure.target_folder_id);
}

// Everything create_message_row reads from the message. A row whose signature
// is unchanged is kept as it is; otherwise it is rebuilt.
function message_render_signature(message)
{
    return JSON.stringify([
        message.seen,
        message.local_deleted,
        message.pending || null,
        message.from_display,
        message.from,
        message.subject,
        message.snippet,
        message.has_attachments,
        message.date_unix,
        message.folder_id,
        message.account_id,
        message.gone || false,
    ]);
}

// Which changes a merge may apply.
//   insert: add rows for new messages. Otherwise they are left out for now.
//   remove: drop rows whose message left the view. Otherwise they are kept
//       and marked gone.
// Rows the user trashed are always kept while they fade. See DELETION FADING.
const MERGE_APPLY_ALL = {insert: true, remove: true};
const MERGE_APPLY_IN_PLACE = {insert: false, remove: false};

// mode is one of:
//   "user": a response to something the user just did, like Restore. All
//       changes are applied at once.
//   "background": after a sync. Applies everything at once if the user is
//       away when the response arrives. Otherwise applies MERGE_APPLY_IN_PLACE
//       and hands the new and gone rows to shift_with_warning.

function merge_messages(mode)
{
    mode = mode || "user";
    if (active_kind === null || active_id === null)
    {
        return;
    }
    const departure_serial = pending_move_departure_serial;

    // The window runs down to the oldest message any page has returned,
    // including messages left out of the list.
    let bound = null;
    if (messages_page_cursor !== null)
    {
        if (messages_page_cursor.date_unix === null || messages_page_cursor.date_unix === undefined)
        {
            // The server cannot express a position without a date, so the
            // window cannot be re-read exactly. Fall back to a full reload.
            load_messages(true);
            return;
        }
        bound = messages_page_cursor;
    }

    const serial = ++messages_request_serial;
    if (messages_request)
    {
        messages_request.abort();
    }
    messages_loading = true;
    news_spinner.show(100);

    const fresh_messages = [];

    function stop()
    {
        messages_loading = false;
        news_spinner.hide();
    }

    function request_page(before)
    {
        const parameters = {};
        if (bound === null)
        {
            // Nothing is shown yet, so the window is simply the first page.
            parameters.limit = MESSAGE_PAGE_SIZE;
        }
        else
        {
            parameters.limit = MESSAGE_WINDOW_PAGE_SIZE;
            parameters.since_date = bound.date_unix;
            parameters.since_id = bound.id;
        }
        if (before !== null)
        {
            parameters.before_date = before.date_unix;
            parameters.before_id = before.id;
        }
        messages_request = request_messages(parameters, function(response)
        {
            if (serial !== messages_request_serial)
            {
                return;
            }
            if (!response.meta.completed)
            {
                stop();
                return;
            }
            if (!api_was_ok(response))
            {
                // The list on screen is still valid, just not fresh.
                stop();
                console.warn("Could not merge the message list.", response);
                return;
            }
            const data = response.data;
            fresh_messages.push(...data.messages);
            if (bound !== null && data.has_more && data.messages.length)
            {
                // The window is larger than one request. Keep reading inside it.
                request_page(fresh_messages[fresh_messages.length - 1]);
                return;
            }
            stop();
            // With a bound, has_more only described the window. Whether older
            // messages exist beyond the oldest row has not changed.
            const has_more = (bound === null) ? data.has_more : messages_has_more;
            if (bound === null && fresh_messages.length)
            {
                const last = fresh_messages[fresh_messages.length - 1];
                messages_page_cursor = {date_unix: last.date_unix, id: last.id};
            }
            reconcile_pending_move_departures_from_fresh(
                fresh_messages,
                departure_serial,
                true
            );
            // A message deleted here, or in another tab, counts as gone from
            // the view. Rows still fading out keep their place until then.
            const listed = fresh_messages.filter(function(message)
            {
                if (
                    is_pending_delete(message) &&
                    !fading_ids.has(String(message.id))
                )
                {
                    return false;
                }
                return !message_is_hidden_by_pending_move(message);
            });
            if (mode === "user" || is_user_away())
            {
                apply_message_window(listed, has_more, MERGE_APPLY_ALL);
            }
            else
            {
                // New messages and rows that left the view move after a
                // warning.
                const result = apply_message_window(listed, has_more, MERGE_APPLY_IN_PLACE);
                shift_with_warning(result.held_messages, result.gone_ids);
            }
            setTimeout(maybe_load_more_messages, 0);
        });
    }

    request_page(null);
}

// Returns what was left for later:
//   held_messages: new messages that were not inserted.
//   gone_ids: rows kept and marked gone although their message left the view.
function apply_message_window(fresh_messages, has_more, options)
{
    const old_by_id = new Map(messages_data.map(message => [String(message.id), message]));
    const fresh_ids = new Set(fresh_messages.map(message => String(message.id)));
    const held_messages = [];
    const gone_ids = [];

    const merged = [];
    for (const message of fresh_messages)
    {
        const message_id = String(message.id);
        const old = old_by_id.get(message_id);
        if (!old && !options.insert)
        {
            held_messages.push(message);
            continue;
        }
        if (old && trashed_ids.has(message_id))
        {
            // mark_trashed_local points a trashed row at the Trash folder so
            // that moving it again behaves correctly. The server still reports
            // the original folder until the delete is flushed.
            message.folder_id = old.folder_id;
        }
        merged.push(message);
    }
    for (const old of messages_data)
    {
        const message_id = String(old.id);
        if (fresh_ids.has(message_id))
        {
            continue;
        }
        if (trashed_ids.has(message_id))
        {
            // Rows the user trashed keep their place while they fade, even
            // once the message has left this view.
            merged.push(old);
            continue;
        }
        if (options.remove)
        {
            continue;
        }
        gone_ids.push(message_id);
        merged.push(old.gone ? old : Object.assign({}, old, {gone: true}));
    }
    merged.sort(compare_messages_newest_first);

    // Gone rows cannot be acted on, so they leave the selection too.
    const selectable_ids = new Set(
        merged.filter(message => !message.gone).map(message => String(message.id))
    );
    for (const message_id of Array.from(selected_ids))
    {
        if (!selectable_ids.has(message_id))
        {
            selected_ids.delete(message_id);
        }
    }
    if (selection_anchor_id !== null && !selectable_ids.has(String(selection_anchor_id)))
    {
        selection_anchor_id = null;
    }
    if (selection_cursor_id !== null && !selectable_ids.has(String(selection_cursor_id)))
    {
        selection_cursor_id = null;
    }

    const scroll_anchor = capture_scroll_anchor();

    // Work out the children the list should have, reusing existing rows and
    // separators where possible. Rows are rebuilt only when what they show
    // has changed; create_message_row reads selected_ids and trashed_ids, so
    // a rebuilt row keeps its selection and strikethrough.
    const existing_rows = new Map();
    for (const row of messages_element.querySelectorAll(".message"))
    {
        existing_rows.set(String(row.dataset.id), row);
    }
    const existing_headers = new Map();
    for (const header of messages_element.querySelectorAll(".date_header"))
    {
        if (!existing_headers.has(header.dataset.day))
        {
            existing_headers.set(header.dataset.day, header);
        }
    }

    const desired = [];
    let previous_day = null;
    for (const message of merged)
    {
        const day = message_day_key(message);
        if (day !== null && day !== previous_day)
        {
            let header = existing_headers.get(day);
            if (header)
            {
                existing_headers.delete(day);
            }
            else
            {
                header = create_date_header(message);
            }
            desired.push(header);
        }
        previous_day = day;

        const message_id = String(message.id);
        const old = old_by_id.get(message_id);
        const row = existing_rows.get(message_id);
        if (
            row &&
            old &&
            message_render_signature(old) === message_render_signature(message)
        )
        {
            desired.push(row);
        }
        else
        {
            desired.push(create_message_row(message));
        }
    }
    if (merged.length === 0)
    {
        const empty = messages_element.querySelector(".empty_message");
        desired.push(empty || create_empty_message());
    }

    // Drop everything that is not wanted, then put the wanted nodes in order.
    // Nodes already in the right place are not touched, so most rows never
    // leave the DOM.
    const wanted = new Set(desired);
    for (const node of Array.from(messages_element.childNodes))
    {
        if (!wanted.has(node))
        {
            node.remove();
        }
    }
    let cursor = messages_element.firstChild;
    for (const node of desired)
    {
        if (node === cursor)
        {
            cursor = cursor.nextSibling;
        }
        else
        {
            messages_element.insertBefore(node, cursor);
        }
    }

    messages_data = merged;
    messages_rendered = merged.length;
    messages_has_more = has_more;
    update_selection_classes();
    apply_filter();
    restore_scroll_anchor(scroll_anchor);
    refresh_shift_warning_marks();
    return {held_messages: held_messages, gone_ids: gone_ids};
}

// Remember where the visible rows are so that rows inserted or removed above
// them do not move them on screen. At the very top of the list there is
// nothing to hold: new messages should push in where the user can see them.
function capture_scroll_anchor()
{
    if (messages_element.scrollTop <= 0)
    {
        return null;
    }
    const list_rect = messages_element.getBoundingClientRect();
    const candidates = [];
    for (const row of messages_element.querySelectorAll(".message:not(.hidden)"))
    {
        const rect = row.getBoundingClientRect();
        if (rect.bottom <= list_rect.top)
        {
            continue;
        }
        if (rect.top >= list_rect.bottom)
        {
            break;
        }
        candidates.push({id: String(row.dataset.id), offset: rect.top - list_rect.top});
    }
    return candidates;
}

// Scroll so that the first anchored row that still exists sits where it was.
function restore_scroll_anchor(candidates)
{
    if (!candidates)
    {
        return;
    }
    const list_rect = messages_element.getBoundingClientRect();
    for (const candidate of candidates)
    {
        const row = message_row(candidate.id);
        if (!row || row.classList.contains("hidden"))
        {
            continue;
        }
        const offset = row.getBoundingClientRect().top - list_rect.top;
        messages_element.scrollTop += offset - candidate.offset;
        return;
    }
}

// Rows the keyboard and range selection can land on. Gone rows are skipped.
function get_visible_rows()
{
    return Array.from(messages_element.querySelectorAll(".message:not(.hidden):not(.gone)"));
}

function get_selected_ids()
{
    return Array.from(messages_element.querySelectorAll(".message_selected:not(.hidden)"))
        .map(row => row.dataset.id);
}

function update_selection_classes()
{
    for (const row of messages_element.querySelectorAll(".message"))
    {
        row.classList.toggle("message_selected", selected_ids.has(String(row.dataset.id)));
    }
}

function select_only(message_id)
{
    selected_ids = new Set([String(message_id)]);
    selection_anchor_id = String(message_id);
    selection_cursor_id = String(message_id);
    update_selection_classes();
}

function toggle_ctrl_selection(message_id)
{
    message_id = String(message_id);
    if (selected_ids.has(message_id))
    {
        selected_ids.delete(message_id);
    }
    else
    {
        selected_ids.add(message_id);
    }
    selection_anchor_id = message_id;
    selection_cursor_id = message_id;
    update_selection_classes();
}

function select_range(message_id)
{
    const rows = get_visible_rows();
    const target_index = rows.findIndex(row => String(row.dataset.id) === String(message_id));
    const anchor_index = rows.findIndex(row => String(row.dataset.id) === String(selection_anchor_id));
    if (target_index === -1 || anchor_index === -1)
    {
        select_only(message_id);
        return;
    }
    const start = Math.min(target_index, anchor_index);
    const end = Math.max(target_index, anchor_index);
    selected_ids = new Set();
    for (let index = start; index <= end; index += 1)
    {
        selected_ids.add(String(rows[index].dataset.id));
    }
    selection_cursor_id = String(message_id);
    update_selection_classes();
}

// Shift-Up and Shift-Down rebuild the selection between the fixed anchor and
// the message next to the moving end. Reversing direction therefore contracts
// the selection instead of starting a new range.
function shift_select_neighbor(direction)
{
    const rows = get_visible_rows();
    if (rows.length === 0)
    {
        return;
    }
    const index_by_id = new Map();
    for (let index = 0; index < rows.length; index += 1)
    {
        index_by_id.set(String(rows[index].dataset.id), index);
    }

    const selected_indices = [];
    for (let index = 0; index < rows.length; index += 1)
    {
        if (selected_ids.has(String(rows[index].dataset.id)))
        {
            selected_indices.push(index);
        }
    }
    if (selected_indices.length === 0)
    {
        return;
    }

    let cursor_index = index_by_id.get(String(selection_cursor_id));
    if (cursor_index === undefined || !selected_ids.has(String(selection_cursor_id)))
    {
        cursor_index = null;
    }
    if (cursor_index === null)
    {
        // A selection can exist without a tracked cursor, for example after
        // Ctrl-A. Continue from its last visible row.
        cursor_index = selected_indices[selected_indices.length - 1];
    }

    let anchor_index = index_by_id.get(String(selection_anchor_id));
    if (anchor_index === undefined || !selected_ids.has(String(selection_anchor_id)))
    {
        anchor_index = null;
    }
    if (anchor_index === null)
    {
        // Keep the anchor at the end farthest from the cursor so the first
        // step extends the existing selection.
        const first_index = selected_indices[0];
        const last_index = selected_indices[selected_indices.length - 1];
        anchor_index = (
            Math.abs(first_index - cursor_index) >=
            Math.abs(last_index - cursor_index)
        ) ? first_index : last_index;
    }

    const target_index = cursor_index + direction;
    if (target_index < 0 || target_index >= rows.length)
    {
        return;
    }

    selection_anchor_id = String(rows[anchor_index].dataset.id);
    selection_cursor_id = String(rows[target_index].dataset.id);

    selected_ids = new Set();
    const start = Math.min(anchor_index, target_index);
    const end = Math.max(anchor_index, target_index);
    for (let index = start; index <= end; index += 1)
    {
        selected_ids.add(String(rows[index].dataset.id));
    }
    update_selection_classes();
    rows[target_index].scrollIntoView({block: "nearest"});
    update_reader_for_selection(selection_cursor_id);
}

function update_reader_for_selection(message_id)
{
    if (get_selected_ids().length === 1 && selected_ids.has(String(message_id)))
    {
        const message = find_message(message_id);
        reader.show_message(message_id, message ? message.subject : "");
    }
    else if (get_selected_ids().length === 0)
    {
        reader.clear();
    }
}

function on_messages_click(event)
{
    const delete_button = event.target.closest(".delete_button");
    if (delete_button)
    {
        const delete_row = delete_button.closest(".message");
        if (delete_row)
        {
            delete_messages([delete_row.dataset.id]);
        }
        return;
    }

    if (event.target.classList.contains("read_indicator"))
    {
        const dot_row = event.target.closest(".message");
        if (!dot_row)
        {
            return;
        }
        event.stopPropagation();
        toggle_message_seen(dot_row.dataset.id);
        return;
    }

    const row = event.target.closest(".message");
    if (!row)
    {
        return;
    }
    const message_id = row.dataset.id;

    if (event.ctrlKey)
    {
        toggle_ctrl_selection(message_id);
    }
    else if (event.shiftKey)
    {
        select_range(message_id);
    }
    else
    {
        select_only(message_id);
    }

    update_reader_for_selection(message_id);
}

function on_messages_dblclick(event)
{
    if (event.target.classList.contains("read_indicator") || event.target.closest(".delete_button"))
    {
        return;
    }
    const row = event.target.closest(".message");
    if (!row)
    {
        return;
    }
    MessageReader.open_in_new_tab(row.dataset.id);
}

function toggle_message_seen(message_id)
{
    const message = find_message(message_id);
    if (!message)
    {
        return;
    }
    const seen = !message.seen;
    api.messages.set_seen(message.id, seen, function(response)
    {
        if (!api_was_ok(response))
        {
            show_api_error(response);
            return;
        }
        set_seen_local(message.id, seen);
    });
}

function set_seen_local(message_id, seen)
{
    const message = find_message(message_id);
    const row = message_row(message_id);
    if (!message)
    {
        return;
    }
    const was_unread = !message.seen;
    message.seen = seen;
    if (row)
    {
        row.classList.toggle("unread", !seen);
        const indicator = row.querySelector(".read_indicator");
        if (indicator)
        {
            indicator.title = seen ? "Mark unread" : "Mark read";
            indicator.setAttribute("aria-label", indicator.title);
        }
    }
    if (was_unread && seen)
    {
        adjust_unread(message.folder_id, -1);
    }
    else if (!was_unread && !seen)
    {
        adjust_unread(message.folder_id, +1);
    }
}

function trash_folder_for_account(account_id)
{
    const account = find_account(account_id);
    if (!account)
    {
        return null;
    }
    const folder = account.folders.find(item => item.special_use === "\\Trash");
    return folder ? folder.id : null;
}

function mark_trashed_local(message_id)
{
    message_id = String(message_id);
    trashed_ids.add(message_id);
    const message = find_message(message_id);
    if (message)
    {
        const trash_folder_id = trash_folder_for_account(message.account_id);
        if (trash_folder_id !== null)
        {
            message.folder_id = trash_folder_id;
        }
    }
    const row = message_row(message_id);
    if (row)
    {
        row.classList.add("trashed");
    }
}

function untrash_local(message_id, folder_id)
{
    message_id = String(message_id);
    trashed_ids.delete(message_id);
    stop_fading(message_id);
    const message = find_message(message_id);
    if (message && folder_id !== undefined && folder_id !== null)
    {
        message.folder_id = folder_id;
    }
    const row = message_row(message_id);
    if (row)
    {
        row.classList.remove("trashed");
    }
}

function set_message_pending_local(message_id, pending)
{
    message_id = String(message_id);
    const message = find_message(message_id);
    if (message)
    {
        message.pending = pending || null;
    }
    const row = message_row(message_id);
    if (!row)
    {
        return;
    }
    const badge = row.querySelector(".pending_badge");
    if (!pending)
    {
        row.classList.remove("pending", "pending_conflict");
        if (badge)
        {
            badge.textContent = "";
            badge.title = "";
        }
        return;
    }
    const conflicted = (
        pending.state === "conflicted" ||
        pending.state === "failed"
    );
    row.classList.add("pending");
    row.classList.toggle("pending_conflict", conflicted);
    if (badge)
    {
        badge.textContent = conflicted ? "!" : "↑";
        badge.title = conflicted
            ? `${pending.label || "Action"} could not be synced (${pending.state}).`
            : `${pending.label || "Action"} waiting to sync.`;
    }
}

// A flushed operation no longer belongs in the row's pending cell, but the
// message list is not reloaded after a flush. Re-read the queue for the account
// and repaint the badges of the rows that are on screen.
function refresh_visible_pending_states(account_id)
{
    if (account_id === null || account_id === undefined)
    {
        return;
    }
    const observed_serial = pending_move_departure_serial;
    api.accounts.get_pending(account_id, function(response)
    {
        if (!api_was_ok(response))
        {
            return;
        }
        const latest = new Map();
        const departures = new Map();
        // The endpoint returns rows oldest first, so the last row for a
        // message is the newest one.
        for (const operation of response.data.operations || [])
        {
            if (operation.message_id === null || operation.message_id === undefined)
            {
                continue;
            }
            latest.set(String(operation.message_id), {
                operation: operation.operation,
                label: operation.label,
                state: operation.state,
            });
            if (
                operation.state === "pending" &&
                operation.operation === "move"
            )
            {
                departures.set(String(operation.message_id), {
                    operation: "move",
                    target_folder_id: operation.target_folder_id,
                });
            }
        }
        for (const [message_id, departure] of departures)
        {
            const pending = latest.get(message_id);
            if (pending)
            {
                pending.departure = departure;
            }
        }
        let cleared_departure = false;
        for (const [message_id, departure] of Array.from(pending_move_departures))
        {
            if (
                String(departure.account_id) !== String(account_id) ||
                departure.serial > observed_serial
            )
            {
                continue;
            }
            if (!departures.has(message_id))
            {
                pending_move_departures.delete(message_id);
                cleared_departure = true;
                continue;
            }
            departure.target_folder_id = departures.get(message_id).target_folder_id;
        }
        for (const row of messages_element.querySelectorAll(".message"))
        {
            const message = find_message(row.dataset.id);
            if (!message || String(message.account_id) !== String(account_id))
            {
                continue;
            }
            set_message_pending_local(message.id, latest.get(String(message.id)) || null);
        }
        if (cleared_departure && account_in_active_view(account_id))
        {
            schedule_background_merge();
        }
    });
}

function message_matches_filter(message)
{
    const searchterm = (filter_input.value || "").trim().toLocaleLowerCase();
    if (searchterm === "")
    {
        return true;
    }
    const text = [
        message.from_display,
        message.subject,
        message.snippet,
        format_addresses(message.from),
    ].join(" ").toLocaleLowerCase();
    return text.indexOf(searchterm) !== -1;
}

function apply_filter()
{
    for (const row of messages_element.querySelectorAll(".message"))
    {
        const message = find_message(row.dataset.id);
        if (!message)
        {
            continue;
        }
        row.classList.toggle("hidden", !message_matches_filter(message));
    }
    update_date_headers();
}

function update_date_headers()
{
    // A separator is shown only while at least one message below it and above
    // the next separator is visible. A separator whose messages were all
    // removed is dropped from the DOM instead of lingering unseen.
    let header = null;
    let has_rows = false;
    let has_visible_rows = false;

    function finish_group()
    {
        if (header === null)
        {
            return;
        }
        if (!has_rows)
        {
            header.remove();
        }
        else
        {
            header.classList.toggle("hidden", !has_visible_rows);
        }
    }

    for (const child of Array.from(messages_element.children))
    {
        if (child.classList.contains("date_header"))
        {
            finish_group();
            header = child;
            has_rows = false;
            has_visible_rows = false;
            continue;
        }
        if (!child.classList.contains("message"))
        {
            continue;
        }
        has_rows = true;
        if (!child.classList.contains("hidden"))
        {
            has_visible_rows = true;
        }
    }
    finish_group();
}

function select_all_visible()
{
    for (const row of get_visible_rows())
    {
        selected_ids.add(String(row.dataset.id));
    }
    update_selection_classes();
}

function navigate(direction)
{
    const rows = get_visible_rows();
    if (rows.length === 0)
    {
        return;
    }
    let index = rows.findIndex(row => selected_ids.has(String(row.dataset.id)));
    if (index === -1)
    {
        index = 0;
    }
    else
    {
        index += direction;
    }
    index = Math.max(0, Math.min(index, rows.length - 1));
    const row = rows[index];
    select_only(row.dataset.id);
    row.scrollIntoView({block: "nearest"});
    const message = find_message(row.dataset.id);
    reader.show_message(row.dataset.id, message ? message.subject : "");
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// READER

function mark_message_read(message_id)
{
    const message = find_message(message_id);
    if (!message || message.seen)
    {
        return;
    }
    set_seen_local(message_id, true);
    api.messages.set_seen(message_id, true, function(response)
    {
        if (!api_was_ok(response))
        {
            set_seen_local(message_id, false);
            console.warn("Could not mark message as read on the server.");
        }
    });
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// TOOLBAR ACTIONS

function selected_or_current_ids()
{
    const ids = get_selected_ids();
    if (ids.length > 0)
    {
        return ids;
    }
    if (reader.current_message_id !== null)
    {
        const message = find_message(reader.current_message_id);
        if (message && message.gone)
        {
            // The reader can still show a message that has since left the
            // view, but there is nothing left on the server to act on.
            return [];
        }
        return [reader.current_message_id];
    }
    return [];
}

function batch_result_handler(response, action)
{
    if (!api_was_ok(response))
    {
        show_api_error(response);
        return;
    }
    action(response.data);
}

function mark_selected(seen, ids)
{
    if (!ids)
    {
        ids = selected_or_current_ids();
    }
    if (ids.length === 0)
    {
        return;
    }
    api.messages.batch_set_seen(ids, seen, function(response)
    {
        batch_result_handler(response, function(returned_ids)
        {
            for (const message_id of returned_ids)
            {
                set_seen_local(message_id, seen);
            }
        });
    });
}

// Blank the reader if it shows one of these messages. A message that is not
// among them stays open.
function clear_reader_if_showing(message_ids)
{
    if (reader.current_message_id === null)
    {
        return;
    }
    const id_set = new Set((message_ids || []).map(String));
    if (id_set.has(String(reader.current_message_id)))
    {
        reader.clear();
    }
}

function remove_messages_locally(message_ids)
{
    const id_set = new Set((message_ids || []).map(String));
    if (id_set.size === 0)
    {
        return;
    }
    messages_data = messages_data.filter(message => !id_set.has(String(message.id)));
    messages_rendered = messages_data.length;
    for (const row of messages_element.querySelectorAll(".message"))
    {
        if (id_set.has(String(row.dataset.id)))
        {
            row.remove();
        }
    }
    for (const message_id of id_set)
    {
        selected_ids.delete(message_id);
        trashed_ids.delete(message_id);
    }
    selection_anchor_id = null;
    selection_cursor_id = null;
    if (messages_data.length === 0)
    {
        render_messages(true);
    }
    else
    {
        apply_filter();
    }
}

function move_messages_to_account(ids, folder_id)
{
    api.messages.batch_move_to_account(ids, folder_id, function(response)
    {
        batch_result_handler(response, function(data)
        {
            const entries = (data && data.messages) ? data.messages : [];
            const to_remove = [];
            for (const entry of entries)
            {
                const message_id = String(entry.id);
                if (entry.copy_only)
                {
                    // The source has no usable Trash folder, or the message is
                    // already in Trash. The copy is queued but the source row
                    // must stay where it is.
                    set_message_pending_local(message_id, entry.pending);
                }
                else
                {
                    to_remove.push(message_id);
                }
            }
            if (to_remove.length)
            {
                clear_reader_if_showing(to_remove);
                remove_messages_locally(to_remove);
            }
            load_accounts();
        });
    });
}

function move_messages(ids, folder_id)
{
    if (!folder_id || !ids || ids.length === 0)
    {
        return;
    }

    const target_folder = find_folder(folder_id);
    if (!target_folder)
    {
        return;
    }
    const messages = ids.map(find_message).filter(Boolean);
    if (messages.length === 0)
    {
        return;
    }
    const source_account_ids = new Set(
        messages.map(message => String(message.account_id))
    );
    const cross_account = Array.from(source_account_ids).some(
        account_id => account_id !== String(target_folder.account_id)
    );
    if (cross_account)
    {
        if (source_account_ids.size !== 1)
        {
            alert("Move requires messages from one account.");
            return;
        }
        move_messages_to_account(ids, folder_id);
        return;
    }

    const previously_trashed = new Set(
        ids.map(String).filter(message_id => trashed_ids.has(String(message_id)))
    );
    const target_is_trash = target_folder.special_use === "\\Trash";
    const target_in_active_view = folder_in_active_view(folder_id);

    api.messages.batch_move(ids, folder_id, function(response)
    {
        batch_result_handler(response, function(returned_ids)
        {
            const to_remove = [];
            for (const message_id of returned_ids)
            {
                const message = find_message(message_id);
                if (
                    message &&
                    String(message.folder_id) === String(folder_id) &&
                    !previously_trashed.has(String(message_id))
                )
                {
                    // Already in the destination folder; the queue treated
                    // this as a no-op.
                    continue;
                }
                if (previously_trashed.has(String(message_id)))
                {
                    if (target_is_trash)
                    {
                        // Moving to trash again is a no-op; keep the row trashed.
                        continue;
                    }
                    untrash_local(message_id, folder_id);
                    if (!folder_in_active_view(folder_id))
                    {
                        to_remove.push(message_id);
                    }
                }
                else if (!target_in_active_view)
                {
                    to_remove.push(message_id);
                }
            }
            if (to_remove.length)
            {
                record_pending_move_departures(to_remove, folder_id);
                clear_reader_if_showing(to_remove);
                remove_messages_locally(to_remove);
            }
            load_accounts();
        });
    });
}

function delete_messages(ids)
{
    if (!ids || ids.length === 0)
    {
        return;
    }
    // Show the messages as trashed immediately and queue the delete. The
    // rows get a strikethrough and fade out, then close. See DELETION FADING.
    const previous_state = new Map();
    for (const message_id of ids)
    {
        const state = {
            trashed: trashed_ids.has(String(message_id)),
            folder_id: null,
        };
        const message = find_message(message_id);
        if (message)
        {
            state.folder_id = message.folder_id;
        }
        previous_state.set(String(message_id), state);
        mark_trashed_local(message_id);
    }
    start_fading(ids);

    api.messages.batch_delete(ids, function(response)
    {
        if (!api_was_ok(response))
        {
            // Roll the optimistic strikethrough back for the rows that were
            // not already trashed before this request.
            for (const [message_id, state] of previous_state)
            {
                if (state.trashed)
                {
                    continue;
                }
                untrash_local(message_id, state.folder_id);
            }
            show_api_error(response);
            return;
        }
        // The row is only queued at this point. Apply the queue state the
        // server reported so the pending cell shows the delete until the
        // flush reaches the server, then refresh the badges after the flush.
        const entries = (response.data && response.data.messages) ? response.data.messages : [];
        for (const entry of entries)
        {
            const state = previous_state.get(String(entry.id));
            if (!entry.pending && state && !state.trashed)
            {
                // Nothing was queued, because the message is already in the
                // Trash. Keep the row instead of fading it out only for the
                // next sync to bring it back.
                untrash_local(entry.id, state.folder_id);
                continue;
            }
            set_message_pending_local(entry.id, entry.pending);
        }
        load_accounts();
    });
}

function delete_selected()
{
    delete_messages(selected_or_current_ids());
}

function restore_messages(ids)
{
    if (!ids || ids.length === 0)
    {
        return;
    }
    api.messages.batch_restore(ids, function(response)
    {
        if (!api_was_ok(response))
        {
            show_api_error(response);
            return;
        }
        for (const message_id of ids)
        {
            const message = find_message(message_id);
            const folder_id = message ? message.folder_id : null;
            untrash_local(message_id, folder_id);
            if (message)
            {
                message.local_deleted = false;
            }
        }
        load_accounts();
        merge_messages("user");
    });
}

function refresh_account(account_id)
{
    api.accounts.refresh(account_id, function(response)
    {
        if (!api_was_ok(response))
        {
            show_api_error(response);
        }
    });
}

function refresh_all()
{
    api.accounts.refresh_all(function(response)
    {
        if (!api_was_ok(response))
        {
            show_api_error(response);
        }
    });
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// CONTEXT MENU

function show_account_contextmenu(event, kind, id, account_id, title)
{
    event.preventDefault();
    event.stopPropagation();
    context_target = {
        kind: kind,
        id: id,
        account_id: account_id,
    };
    const account = find_account(account_id);
    const pending_count = account ? (account.pending_count || 0) : 0;
    const conflict_count = account ? (account.conflict_count || 0) : 0;
    if (context_retry_pending_button)
    {
        context_retry_pending_button.classList.toggle("hidden", pending_count === 0);
    }
    if (context_discard_pending_button)
    {
        context_discard_pending_button.classList.toggle(
            "hidden",
            (pending_count + conflict_count) === 0
        );
    }
    context_title.textContent = title;
    context_settings_link.href = `/account/${account_id}/settings`;
    contextmenus.show_menu(event, context_menu);
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// MESSAGE CONTEXT MENU

function on_messages_contextmenu(event)
{
    const row = event.target.closest(".message");
    if (!row)
    {
        return;
    }
    event.preventDefault();
    event.stopPropagation();

    const message_id = String(row.dataset.id);
    if (!selected_ids.has(message_id))
    {
        select_only(message_id);
    }
    const ids = get_selected_ids();
    if (ids.length === 0)
    {
        return;
    }
    build_message_contextmenu(ids);
    contextmenus.show_menu(event, message_context_menu);
}

function build_message_contextmenu(ids)
{
    message_context_ids = ids;
    if (ids.length === 1)
    {
        const message = find_message(ids[0]);
        message_context_title.textContent = message ? (message.subject || "(no subject)") : "Message";
    }
    else
    {
        message_context_title.textContent = `${ids.length} messages`;
    }

    const can_restore = ids.some(function(message_id)
    {
        const message = find_message(message_id);
        const pending_delete = Boolean(
            message &&
            message.pending &&
            message.pending.operation === "delete"
        );
        return Boolean(
            trashed_ids.has(String(message_id)) ||
            (message && (message.local_deleted || pending_delete))
        );
    });
    message_context_restore_button.classList.toggle("hidden", !can_restore);

    common.delete_all_children(message_context_move_list);
    const destinations = message_context_destinations(ids);
    if (destinations.note)
    {
        const note = document.createElement("div");
        note.classList.add("context_note");
        note.textContent = destinations.note;
        message_context_move_list.appendChild(note);
    }
    let last_account_id = null;
    for (const destination of destinations.folders)
    {
        const account = destination.account;
        const folder = destination.folder;
        if (String(account.id) !== String(last_account_id))
        {
            const heading = document.createElement("div");
            heading.classList.add("context_note");
            heading.textContent = account.display_name;
            message_context_move_list.appendChild(heading);
            last_account_id = account.id;
        }
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = folder.display_name || folder.name;
        button.title = `${account.display_name}: ${folder.name}`;
        button.addEventListener("click", function()
        {
            contextmenus.hide_open_menus();
            move_messages(ids, folder.id);
        });
        message_context_move_list.appendChild(button);
    }
}

function message_context_destinations(ids)
{
    const messages = ids.map(find_message).filter(Boolean);
    if (messages.length === 0)
    {
        return {folders: [], note: "Move is unavailable."};
    }
    const source_account_id = messages[0].account_id;
    if (!messages.every(message => String(message.account_id) === String(source_account_id)))
    {
        return {folders: [], note: "Move requires messages from one account."};
    }
    const folder_ids = new Set(messages.map(message => String(message.folder_id)));
    const current_folder_id = folder_ids.size === 1 ? Array.from(folder_ids)[0] : null;
    const is_source = account => String(account.id) === String(source_account_id);
    // The messages' own account comes first, the rest keep the sidebar order.
    const ordered_accounts = [
        ...accounts_data.filter(is_source),
        ...accounts_data.filter(account => !is_source(account)),
    ];
    const folders = [];
    for (const account of ordered_accounts)
    {
        for (const folder of account.folders)
        {
            if (!folder.selectable)
            {
                continue;
            }
            if (current_folder_id !== null && String(folder.id) === current_folder_id)
            {
                continue;
            }
            folders.push({account: account, folder: folder});
        }
    }
    return {
        folders: folders,
        note: folders.length === 0 ? "No other folders." : "",
    };
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// DRAG AND DROP

function clear_drop_targets()
{
    if (!accounts_element)
    {
        return;
    }
    for (const folder_element of accounts_element.querySelectorAll(".folder.drop_target"))
    {
        folder_element.classList.remove("drop_target");
    }
}

function clear_drag_state()
{
    if (messages_element)
    {
        for (const row of messages_element.querySelectorAll(".message.dragging"))
        {
            row.classList.remove("dragging");
        }
    }
    clear_drop_targets();
    drag_message_ids = [];
    drag_source_account_ids = new Set();
}

function account_row(element)
{
    if (!element || !element.closest)
    {
        return null;
    }
    const header = element.closest(".account_header");
    if (!header || header.dataset.allAccounts)
    {
        return null;
    }
    return header.closest(".account");
}

function clear_account_drop_target()
{
    if (!accounts_element || account_drop_target === null)
    {
        return;
    }
    for (const account_div of accounts_element.querySelectorAll(".account.drop_before, .account.drop_after"))
    {
        account_div.classList.remove("drop_before", "drop_after");
    }
    account_drop_target = null;
}

function clear_account_drag_state()
{
    if (accounts_element)
    {
        for (const account_div of accounts_element.querySelectorAll(".account.dragging"))
        {
            account_div.classList.remove("dragging");
        }
    }
    clear_account_drop_target();
    drag_account_id = null;
}

function on_account_dragstart(event)
{
    const account_div = account_row(event.target);
    if (!account_div || !event.dataTransfer)
    {
        event.preventDefault();
        return;
    }
    drag_account_id = String(account_div.dataset.accountId);
    event.dataTransfer.effectAllowed = "move";
    // Firefox only starts a drag when some data is set. The custom type lets
    // the panel distinguish an account drag from a message drag.
    event.dataTransfer.setData("application/x-bringmail-account", drag_account_id);
    event.dataTransfer.setData("text/plain", drag_account_id);
    account_div.classList.add("dragging");
}

function on_account_dragend(event)
{
    suppress_account_click_until = Date.now() + 200;
    clear_account_drag_state();
}

function on_account_reorder_dragover(event)
{
    const account_div = account_row(event.target);
    if (
        !account_div ||
        !event.dataTransfer ||
        String(account_div.dataset.accountId) === drag_account_id
    )
    {
        clear_account_drop_target();
        return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";

    const header = account_div.querySelector(".account_header");
    const rect = header.getBoundingClientRect();
    const before = event.clientY < (rect.top + (rect.height / 2));
    if (account_drop_target === account_div && account_drop_before === before)
    {
        return;
    }
    clear_account_drop_target();
    account_drop_target = account_div;
    account_drop_before = before;
    account_div.classList.add(before ? "drop_before" : "drop_after");
}

function ordered_account_ids_after_drop(dragged_id, target_id, before)
{
    const account_ids = accounts_data.map(account => String(account.id));
    const from_index = account_ids.indexOf(String(dragged_id));
    if (from_index === -1)
    {
        return null;
    }
    account_ids.splice(from_index, 1);
    let to_index = account_ids.indexOf(String(target_id));
    if (to_index === -1)
    {
        return null;
    }
    if (!before)
    {
        to_index += 1;
    }
    account_ids.splice(to_index, 0, String(dragged_id));
    return account_ids;
}

function apply_account_order(account_ids)
{
    const by_id = new Map(accounts_data.map(account => [String(account.id), account]));
    const ordered = [];
    for (const account_id of account_ids)
    {
        const account = by_id.get(String(account_id));
        if (!account)
        {
            return false;
        }
        ordered.push(account);
    }
    if (ordered.length !== accounts_data.length)
    {
        return false;
    }
    accounts_data = ordered;
    render_accounts();
    return true;
}

function on_account_reorder_drop(event)
{
    const dragged_id = drag_account_id;
    const target_div = account_drop_target;
    const before = account_drop_before;
    clear_account_drag_state();

    if (
        dragged_id === null ||
        target_div === null ||
        String(target_div.dataset.accountId) === dragged_id
    )
    {
        return;
    }
    event.preventDefault();

    const account_ids = ordered_account_ids_after_drop(
        dragged_id,
        target_div.dataset.accountId,
        before
    );
    if (!account_ids || !apply_account_order(account_ids))
    {
        return;
    }

    api.accounts.reorder(account_ids, function(response)
    {
        if (!api_was_ok(response))
        {
            show_api_error(response);
            load_accounts();
            return;
        }
        accounts_data = response.data;
        render_accounts();
    });
}

function on_messages_dragstart(event)
{
    const row = event.target.closest(".message");
    if (!row || !event.dataTransfer)
    {
        event.preventDefault();
        return;
    }

    const message_id = String(row.dataset.id);
    if (!selected_ids.has(message_id))
    {
        select_only(message_id);
    }
    const ids = get_selected_ids();
    if (ids.length === 0)
    {
        event.preventDefault();
        return;
    }

    const messages = ids.map(find_message).filter(Boolean);
    const account_ids = new Set(
        messages.map(message => String(message.account_id))
    );
    if (account_ids.size !== 1)
    {
        event.preventDefault();
        alert("Move requires messages from one account.");
        return;
    }

    drag_message_ids = ids;
    drag_source_account_ids = account_ids;
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", ids.join(","));
    for (const selected_id of ids)
    {
        const selected_row = message_row(selected_id);
        if (selected_row)
        {
            selected_row.classList.add("dragging");
        }
    }
}

function on_messages_dragend(event)
{
    clear_drag_state();
}

function on_folder_dragover(event)
{
    if (drag_message_ids.length === 0 || drag_source_account_ids.size !== 1)
    {
        return;
    }
    const folder_element = event.target.closest(".folder");
    if (!folder_element)
    {
        return;
    }
    const folder = find_folder(folder_element.dataset.folderId);
    if (!folder || !folder.selectable || !event.dataTransfer)
    {
        return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    for (const other of accounts_element.querySelectorAll(".folder.drop_target"))
    {
        if (other !== folder_element)
        {
            other.classList.remove("drop_target");
        }
    }
    folder_element.classList.add("drop_target");
}

function on_folder_dragleave(event)
{
    const folder_element = event.target.closest(".folder");
    if (!folder_element)
    {
        return;
    }
    if (event.relatedTarget && folder_element.contains(event.relatedTarget))
    {
        return;
    }
    folder_element.classList.remove("drop_target");
}

function on_folder_drop(event)
{
    const folder_element = event.target.closest(".folder");
    if (
        !folder_element ||
        drag_message_ids.length === 0 ||
        drag_source_account_ids.size !== 1
    )
    {
        return;
    }
    event.preventDefault();
    const folder = find_folder(folder_element.dataset.folderId);
    const ids = drag_message_ids.slice();
    clear_drag_state();
    if (!folder || !folder.selectable)
    {
        return;
    }
    move_messages(ids, folder.id);
}

function on_accounts_dragover(event)
{
    if (drag_account_id !== null)
    {
        on_account_reorder_dragover(event);
        return;
    }
    on_folder_dragover(event);
}

function on_accounts_dragleave(event)
{
    if (drag_account_id !== null)
    {
        if (event.relatedTarget && accounts_element.contains(event.relatedTarget))
        {
            return;
        }
        clear_account_drop_target();
        return;
    }
    on_folder_dragleave(event);
}

function on_accounts_drop(event)
{
    if (drag_account_id !== null)
    {
        on_account_reorder_drop(event);
        return;
    }
    on_folder_drop(event);
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// STATUS BAR

function status_account_name(account_id)
{
    if (account_id === undefined || account_id === null)
    {
        return "Unknown account";
    }
    const account = find_account(account_id);
    if (account)
    {
        return account.display_name || account.label || `Account ${account_id}`;
    }
    return `Account ${account_id}`;
}

function status_detail_for(state)
{
    if (!state)
    {
        return "";
    }
    if (state.stage === "folders")
    {
        return state.total ? `Discovering folders (${state.total})` : "Discovering folders…";
    }
    if (state.stage === "folder_start")
    {
        return `Folder ${state.index + 1}/${state.total}: ${state.folder_name}`;
    }
    if (state.stage === "headers" || state.stage === "bodies")
    {
        const label = state.stage === "headers" ? "Headers" : "Messages";
        return `${label}: ${state.folder_name} (${state.done}/${state.total})`;
    }
    if (state.stage === "folder_finished")
    {
        return `Finished ${state.folder_name}`;
    }
    if (state.stage === "outbox_start")
    {
        return "Sending pending actions…";
    }
    if (state.stage === "outbox_progress")
    {
        return `Sending pending actions (${state.done}/${state.total})`;
    }
    if (state.stage === "error")
    {
        return "See account settings for details.";
    }
    if (state.stage === "finished")
    {
        return "Sync complete.";
    }
    return "Preparing account…";
}

function update_status_timestamp()
{
    if (!status_timestamp_element)
    {
        return;
    }
    status_timestamp_element.textContent = new Date().toLocaleString();
}

function set_server_connected(connected)
{
    if (server_connected === connected)
    {
        return;
    }
    server_connected = connected;
    render_status_bar();
}

function init_connection_detection()
{
    http.on_response = function()
    {
        set_server_connected(true);
    };
    http.on_network_error = function()
    {
        set_server_connected(false);
    };
}

function render_status_bar()
{
    if (!status_text_element)
    {
        return;
    }
    update_status_timestamp();
    if (!server_connected)
    {
        status_text_element.textContent = "⚠ Not connected";
        status_text_element.classList.add("not_connected");
        status_detail_element.textContent = "";
        status_spinner.hide();
        return;
    }
    status_text_element.classList.remove("not_connected");
    if (!refresh_status)
    {
        status_text_element.textContent = "Idle";
        status_detail_element.textContent = "";
        status_spinner.hide();
        return;
    }
    if (refresh_status.error)
    {
        status_text_element.textContent = `Sync error: ${refresh_status.name}`;
        status_detail_element.textContent = status_detail_for(refresh_status);
        status_spinner.hide();
        return;
    }
    const verb = String(refresh_status.stage).startsWith("outbox") ? "Sending" : "Syncing";
    status_text_element.textContent = `${verb} ${refresh_status.name}`;
    status_detail_element.textContent = status_detail_for(refresh_status);
    status_spinner.show();
}

function begin_refresh_status(account)
{
    refresh_status = {
        account_id: account.id,
        name: account.display_name || account.label || `Account ${account.id}`,
        stage: "starting",
        folder_name: "",
        done: 0,
        total: 0,
        index: 0,
        error: null,
    };
    render_status_bar();
}

function update_refresh_status(payload)
{
    const payload_account_id = payload.account_id;
    if (!refresh_status)
    {
        const account_id = (
            payload_account_id === undefined ?
            active_account_id :
            payload_account_id
        );
        refresh_status = {
            account_id: account_id,
            name: status_account_name(account_id),
            stage: "starting",
            folder_name: "",
            done: 0,
            total: 0,
            index: 0,
            error: null,
        };
    }
    else if (
        payload_account_id !== undefined &&
        String(refresh_status.account_id) !== String(payload_account_id)
    )
    {
        refresh_status = {
            account_id: payload_account_id,
            name: status_account_name(payload_account_id),
            stage: "starting",
            folder_name: "",
            done: 0,
            total: 0,
            index: 0,
            error: null,
        };
    }
    refresh_status.stage = payload.stage || refresh_status.stage;
    if (payload.folder_name)
    {
        refresh_status.folder_name = payload.folder_name;
    }
    if (payload.index !== undefined)
    {
        refresh_status.index = payload.index;
    }
    if (payload.total !== undefined)
    {
        refresh_status.total = payload.total;
    }
    if (payload.done !== undefined)
    {
        refresh_status.done = payload.done;
    }
    render_status_bar();
}

function finish_refresh_status(payload)
{
    if (
        !refresh_status ||
        String(refresh_status.account_id) !== String(payload.account_id)
    )
    {
        refresh_status = {
            account_id: payload.account_id,
            name: status_account_name(payload.account_id),
            stage: "finished",
            folder_name: "",
            done: 0,
            total: 0,
            index: 0,
            error: null,
        };
    }
    refresh_status.error = payload.error || null;
    refresh_status.stage = payload.error ? "error" : "finished";
    render_status_bar();
}

function finish_refresh_queue()
{
    if (refresh_status && !refresh_status.error)
    {
        refresh_status = null;
    }
    render_status_bar();
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// SHIFT WARNINGS
//
// While the user is active, a change that would move rows they can see is not
// applied at once. A new message is first announced by a pulsing line in the
// gap where it will appear, and a row that is leaving pulses where it is.
// After SHIFT_WARNING_MS, and once the pointer has settled, the rows open or
// close with a short animation, and clicks in the list are ignored until a
// little after they stop moving.
//
// Changes the user cannot see are applied straight away: rows above the
// visible part of the list (the merge holds the visible rows in place), rows
// below it, and rows hidden by the filter.

function prefers_reduced_motion()
{
    return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
}

function first_visible_child()
{
    for (const child of messages_element.children)
    {
        if (!child.classList.contains("hidden"))
        {
            return child;
        }
    }
    return null;
}

// The element a new message will be inserted directly above: the row of the
// next older message, or that row's date separator when the new message
// belongs to a different day. Elements hidden by the filter are skipped. Null
// when the message would go after every row, which moves nothing.
function insertion_anchor(message)
{
    const next = messages_data.find(other => compare_messages_newest_first(message, other) < 0);
    if (!next)
    {
        return null;
    }
    let element = message_row(next.id);
    if (!element)
    {
        return null;
    }
    const previous = element.previousElementSibling;
    if (
        previous &&
        previous.classList.contains("date_header") &&
        message_day_key(message) !== message_day_key(next)
    )
    {
        element = previous;
    }
    while (element && element.classList.contains("hidden"))
    {
        element = element.nextElementSibling;
    }
    return element;
}

// Whether the gap above anchor is on screen. At the very top of the list the
// gap above the first element counts. Otherwise the gap must be below the top
// edge: a gap at or above it is out of view, and the merge keeps the visible
// rows in place when rows are inserted there.
function gap_is_in_view(anchor)
{
    if (messages_element.scrollTop <= 0 && anchor === first_visible_child())
    {
        return true;
    }
    const list_rect = messages_element.getBoundingClientRect();
    const top = anchor.getBoundingClientRect().top;
    return top > list_rect.top + 1 && top < list_rect.bottom;
}

function element_is_in_view(element)
{
    if (element.classList.contains("hidden"))
    {
        return false;
    }
    const list_rect = messages_element.getBoundingClientRect();
    const rect = element.getBoundingClientRect();
    return rect.bottom > list_rect.top && rect.top < list_rect.bottom;
}

// Insert insert_messages and remove the rows in remove_ids, warning first
// about the ones the user can see.
function shift_with_warning(insert_messages, remove_ids)
{
    const quiet_inserts = [];
    const quiet_removals = [];
    const warned_inserts = [];
    const warned_removals = [];
    for (const message of insert_messages)
    {
        const message_id = String(message.id);
        if (find_message(message_id) || (shift_warning && shift_warning.inserts.has(message_id)))
        {
            continue;
        }
        const anchor = message_matches_filter(message) ? insertion_anchor(message) : null;
        if (anchor && gap_is_in_view(anchor))
        {
            warned_inserts.push(message);
        }
        else
        {
            quiet_inserts.push(message);
        }
    }
    for (const message_id of remove_ids.map(String))
    {
        if (shift_warning && shift_warning.removals.has(message_id))
        {
            continue;
        }
        const row = message_row(message_id);
        if (!row)
        {
            continue;
        }
        if (element_is_in_view(row))
        {
            warned_removals.push(message_id);
        }
        else
        {
            quiet_removals.push(message_id);
        }
    }
    if (quiet_inserts.length || quiet_removals.length)
    {
        apply_shift(quiet_inserts, quiet_removals, false);
    }
    if (warned_inserts.length || warned_removals.length)
    {
        add_to_shift_warning(warned_inserts, warned_removals);
    }
}

function add_to_shift_warning(inserts, removal_ids)
{
    const now = Date.now();
    if (shift_warning === null)
    {
        shift_warning = {
            started: now,
            inserts: new Map(),
            removals: new Set(),
            followup: false,
            timer: setTimeout(finish_shift_warning, SHIFT_WARNING_MS),
        };
    }
    else if (now - shift_warning.started > SHIFT_WARNING_JOIN_MS)
    {
        // Too late to share this warning and still be announced for long
        // enough. Merge again once this one is done, which warns about them
        // in turn.
        shift_warning.followup = true;
        return;
    }
    for (const message of inserts)
    {
        shift_warning.inserts.set(String(message.id), message);
    }
    for (const message_id of removal_ids)
    {
        shift_warning.removals.add(String(message_id));
    }
    refresh_shift_warning_marks();
}

// Put the warning classes where the warned changes will happen. Called again
// after every merge, because a merge may rebuild the rows that carry them.
function refresh_shift_warning_marks()
{
    for (const element of messages_element.querySelectorAll(".new_mail_warning, .remove_warning"))
    {
        element.classList.remove("new_mail_warning", "new_mail_warning_top", "remove_warning");
    }
    if (shift_warning === null)
    {
        return;
    }
    const first = first_visible_child();
    for (const message of shift_warning.inserts.values())
    {
        if (find_message(message.id) || !message_matches_filter(message))
        {
            continue;
        }
        const anchor = insertion_anchor(message);
        if (!anchor)
        {
            continue;
        }
        anchor.classList.add("new_mail_warning");
        if (anchor === first)
        {
            anchor.classList.add("new_mail_warning_top");
        }
    }
    for (const message_id of shift_warning.removals)
    {
        const row = message_row(message_id);
        if (row)
        {
            row.classList.add("remove_warning");
        }
    }
}

function pointer_is_busy()
{
    return pointer_down || (Date.now() - last_list_pointer_move) < SHIFT_POINTER_SETTLE_MS;
}

function finish_shift_warning()
{
    if (shift_warning === null)
    {
        return;
    }
    const overdue = Date.now() - shift_warning.started - SHIFT_WARNING_MS;
    if ((pointer_is_busy() || messages_loading) && overdue < SHIFT_POINTER_WAIT_MAX_MS)
    {
        shift_warning.timer = setTimeout(finish_shift_warning, 100);
        return;
    }
    const warning = shift_warning;
    shift_warning = null;
    refresh_shift_warning_marks();
    apply_shift(Array.from(warning.inserts.values()), Array.from(warning.removals), true);
    if (warning.followup)
    {
        schedule_background_merge();
    }
}

function cancel_shift_warning()
{
    if (shift_warning === null)
    {
        return;
    }
    clearTimeout(shift_warning.timer);
    shift_warning = null;
    if (messages_element)
    {
        refresh_shift_warning_marks();
    }
}

function guard_clicks()
{
    click_guard_until = Date.now() + SHIFT_ANIMATION_MS + SHIFT_CLICK_GUARD_MS;
}

function on_shift_guard_event(event)
{
    if (Date.now() < click_guard_until)
    {
        event.preventDefault();
        event.stopPropagation();
    }
}

const SHIFT_CLOSED_KEYFRAME = {
    height: "0px",
    paddingTop: "0px",
    paddingBottom: "0px",
    marginBottom: "0px",
    opacity: 0,
};

function shift_open_keyframe(element)
{
    const style = getComputedStyle(element);
    return {
        height: `${element.getBoundingClientRect().height}px`,
        paddingTop: style.paddingTop,
        paddingBottom: style.paddingBottom,
        marginBottom: style.marginBottom,
        // The element's own opacity right now, which is less than 1 for a
        // trashed, fading, or gone row. Animating from 1 would flash such a
        // row back to full strength as it starts to close.
        opacity: style.opacity,
    };
}

// Open or close element by animating its height. Height is measured as the
// border box, so the box sizing is switched for the length of the animation.
function animate_shift(element, opening)
{
    const open = shift_open_keyframe(element);
    element.style.overflow = "hidden";
    element.style.boxSizing = "border-box";
    const keyframes = opening ? [SHIFT_CLOSED_KEYFRAME, open] : [open, SHIFT_CLOSED_KEYFRAME];
    // A closing element stays closed until it is removed from the DOM.
    const animation = element.animate(keyframes, {
        duration: SHIFT_ANIMATION_MS,
        easing: opening ? "ease-out" : "ease-in",
        fill: opening ? "none" : "forwards",
    });
    function cleanup()
    {
        if (opening)
        {
            element.style.overflow = "";
            element.style.boxSizing = "";
        }
    }
    return animation.finished.then(cleanup, cleanup);
}

// Insert and remove rows. With animate, visible rows close before they are
// removed and new visible rows open once inserted. after, if given, runs once
// the rows are in or out of the DOM.
function apply_shift(inserts, removal_ids, animate, after)
{
    inserts = inserts.filter(message => !find_message(message.id));
    const removal_set = new Set(
        removal_ids.map(String).filter(message_id => find_message(message_id))
    );
    if (inserts.length === 0 && removal_set.size === 0)
    {
        if (after)
        {
            after();
        }
        return;
    }
    const warned = animate;
    animate = animate && !prefers_reduced_motion();
    if (warned)
    {
        guard_clicks();
    }

    const closing = [];
    if (animate)
    {
        for (const message_id of removal_set)
        {
            const row = message_row(message_id);
            if (row && element_is_in_view(row))
            {
                closing.push(row);
            }
        }
        // A date separator whose rows are all leaving closes with them,
        // unless a new message is about to join its day.
        const arriving_days = new Set(inserts.map(message_day_key));
        for (const header of messages_element.querySelectorAll(".date_header"))
        {
            if (arriving_days.has(header.dataset.day) || !element_is_in_view(header))
            {
                continue;
            }
            let has_rows = false;
            let all_leaving = true;
            let sibling = header.nextElementSibling;
            while (sibling && !sibling.classList.contains("date_header"))
            {
                if (sibling.classList.contains("message"))
                {
                    has_rows = true;
                    if (!removal_set.has(String(sibling.dataset.id)))
                    {
                        all_leaving = false;
                        break;
                    }
                }
                sibling = sibling.nextElementSibling;
            }
            if (has_rows && all_leaving)
            {
                closing.push(header);
            }
        }
    }

    function commit()
    {
        const before = new Set(messages_element.children);
        const remaining = messages_data.filter(message => !removal_set.has(String(message.id)));
        apply_message_window(remaining.concat(inserts), messages_has_more, MERGE_APPLY_ALL);
        for (const element of closing)
        {
            // Normally removed by now. Never leave one stuck closed.
            if (element.isConnected)
            {
                for (const animation of element.getAnimations())
                {
                    animation.cancel();
                }
            }
        }
        if (after)
        {
            after();
        }
        if (!warned)
        {
            return;
        }
        guard_clicks();
        for (const element of Array.from(messages_element.children))
        {
            if (before.has(element) || !element_is_in_view(element))
            {
                continue;
            }
            if (!element.classList.contains("message") && !element.classList.contains("date_header"))
            {
                continue;
            }
            if (animate)
            {
                animate_shift(element, true);
            }
            if (element.classList.contains("message"))
            {
                element.classList.add("arrived");
                setTimeout(function()
                {
                    element.classList.remove("arrived");
                }, 1500);
            }
        }
    }

    if (closing.length === 0)
    {
        commit();
        return;
    }
    Promise.all(closing.map(element => animate_shift(element, false))).then(commit);
}

function init_shift_warnings()
{
    const options = {capture: true, passive: true};
    document.addEventListener("pointerdown", function()
    {
        pointer_down = true;
    }, options);
    for (const type of ["pointerup", "pointercancel"])
    {
        document.addEventListener(type, function()
        {
            pointer_down = false;
        }, options);
    }
    window.addEventListener("blur", function()
    {
        pointer_down = false;
    });
    messages_element.addEventListener("pointermove", function()
    {
        last_list_pointer_move = Date.now();
    }, {passive: true});
    messages_element.addEventListener("pointerleave", function()
    {
        last_list_pointer_move = 0;
    });
    // These run before the list's own handlers and swallow the event while
    // rows are moving.
    for (const type of ["click", "dblclick", "auxclick", "contextmenu", "dragstart"])
    {
        messages_element.addEventListener(type, on_shift_guard_event, {capture: true});
    }
}

// Console helpers for trying the warnings without waiting for real mail. They
// do not touch the server. debug_fake_arrival() announces and then inserts a
// made-up message at the top of the view; it cannot be opened, and the next
// sync notices it is not on the server and takes it away again, with a
// warning. debug_fake_departure() takes away the first row on screen; the next
// sync finds it on the server and brings it back, with a warning.
function debug_fake_arrival()
{
    const now = Math.floor(Date.now() / 1000);
    shift_with_warning([{
        id: -Date.now(),
        folder_id: active_folder_id,
        account_id: active_account_id,
        date_unix: now,
        seen: false,
        local_deleted: false,
        pending: null,
        from_display: "Test sender",
        from: [],
        subject: "Test arrival",
        snippet: "",
        has_attachments: false,
    }], []);
}

function debug_fake_departure()
{
    const row = get_visible_rows().find(element_is_in_view);
    if (!row)
    {
        return;
    }
    const message_id = String(row.dataset.id);
    const index = messages_data.findIndex(message => String(message.id) === message_id);
    const gone = Object.assign({}, messages_data[index], {gone: true});
    messages_data[index] = gone;
    selected_ids.delete(message_id);
    row.replaceWith(create_message_row(gone));
    shift_with_warning([], [message_id]);
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// DELETION FADING
//
// A deleted row is struck through at once and fades over DELETE_FADE_MS. Then
// every fading row closes together and the rows below slide up. Each new
// delete restarts the count, so nothing moves until the user has finished
// deleting. While any right-click menu is open the count is paused, and a
// fresh count starts when it closes, so Restore stays within reach. Like any
// shift, the rows wait for the pointer to settle and clicks are guarded after.
// If the reader shows a message that is removed, it goes blank; the selection
// never moves on to another message.

function start_fading(ids)
{
    const now = Date.now();
    for (const message_id of ids.map(String))
    {
        if (!fading_ids.has(message_id))
        {
            fading_ids.set(message_id, now);
        }
        const row = message_row(message_id);
        if (row)
        {
            row.classList.add("fading");
        }
    }
    restart_deletion_timer();
}

function stop_fading(message_id)
{
    message_id = String(message_id);
    if (!fading_ids.delete(message_id))
    {
        return;
    }
    const row = message_row(message_id);
    if (row)
    {
        row.classList.remove("fading");
        row.style.animationDelay = "";
    }
    if (fading_ids.size === 0)
    {
        clearTimeout(deletion_timer);
    }
}

function restart_deletion_timer()
{
    clearTimeout(deletion_timer);
    deletion_timer = setTimeout(finish_deletions, DELETE_FADE_MS);
}

// Pause while a right-click menu is open, then count afresh.
function wait_for_menu_then_restart()
{
    clearTimeout(deletion_timer);
    deletion_timer = setTimeout(function check()
    {
        if (contextmenus.menu_is_open())
        {
            deletion_timer = setTimeout(check, 150);
            return;
        }
        restart_deletion_timer();
    }, 150);
}

function finish_deletions(waiting_since)
{
    if (fading_ids.size === 0)
    {
        return;
    }
    if (contextmenus.menu_is_open())
    {
        wait_for_menu_then_restart();
        return;
    }
    waiting_since = waiting_since || Date.now();
    if (
        (pointer_is_busy() || messages_loading) &&
        (Date.now() - waiting_since) < SHIFT_POINTER_WAIT_MAX_MS
    )
    {
        deletion_timer = setTimeout(function()
        {
            finish_deletions(waiting_since);
        }, 100);
        return;
    }
    const ids = Array.from(fading_ids.keys());
    fading_ids = new Map();
    for (const message_id of ids)
    {
        trashed_ids.delete(message_id);
    }
    apply_shift([], ids, true, function()
    {
        clear_reader_if_showing(ids);
    });
}

function init_deletion_fading()
{
    // Opening a menu during the count pauses it. The menu opens in the
    // list's own contextmenu handler, so look once that has run.
    document.addEventListener("contextmenu", function()
    {
        setTimeout(function()
        {
            if (fading_ids.size > 0 && contextmenus.menu_is_open())
            {
                wait_for_menu_then_restart();
            }
        }, 0);
    }, {capture: true});
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// AWAY DETECTION AND BACKGROUND MERGES

function note_interaction()
{
    last_interaction_time = Date.now();
}

// Away means the tab has been hidden for AWAY_HIDDEN_MS, or the page has had no
// input for AWAY_IDLE_MS. Rows may only move while the user is away.
function is_user_away()
{
    const now = Date.now();
    if (hidden_since !== null && (now - hidden_since) >= AWAY_HIDDEN_MS)
    {
        return true;
    }
    return (now - last_interaction_time) >= AWAY_IDLE_MS;
}

function on_visibility_change()
{
    if (document.hidden)
    {
        hidden_since = Date.now();
        return;
    }
    hidden_since = null;
    note_interaction();
}

function account_in_active_view(account_id)
{
    if (active_kind === "all")
    {
        return true;
    }
    return (
        active_account_id !== null &&
        String(active_account_id) === String(account_id)
    );
}

function schedule_background_merge()
{
    clearTimeout(background_merge_timeout);
    background_merge_timeout = setTimeout(run_background_merge, BACKGROUND_MERGE_DELAY_MS);
}

function run_background_merge(mode)
{
    mode = mode || "background";
    clearTimeout(background_merge_timeout);
    if (active_kind === null)
    {
        return;
    }
    if (messages_loading || drag_message_ids.length > 0 || drag_account_id !== null)
    {
        // Do not interrupt a load the user started, or rebuild rows under a
        // drag. Try again shortly.
        background_merge_timeout = setTimeout(function()
        {
            run_background_merge(mode);
        }, BACKGROUND_MERGE_DELAY_MS);
        return;
    }
    merge_messages(mode);
}

function init_away_detection()
{
    const interaction_events = ["pointermove", "pointerdown", "keydown", "wheel", "touchstart"];
    for (const type of interaction_events)
    {
        document.addEventListener(type, note_interaction, {capture: true, passive: true});
    }
    document.addEventListener("visibilitychange", on_visibility_change);
    if (document.hidden)
    {
        hidden_since = Date.now();
    }
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// SSE

function reset_sse_keepalive_timeout()
{
    clearTimeout(sse_keepalive_timeout);
    sse_keepalive_timeout = setTimeout(function()
    {
        set_server_connected(false);
    }, SSE_KEEPALIVE_TIMEOUT_MS);
}

function reset_sse_watchdog()
{
    clearTimeout(sse_watchdog_timeout);
    sse_watchdog_timeout = setTimeout(start_sse, SSE_WATCHDOG_MS);
}

// Catch up on whatever the event stream missed while it was down: syncs that
// finished, queued actions that were sent, and the end of a refresh queue. The
// list is merged in the background like after any sync, so the user's
// selection, scroll position, and open message survive.
function resync_after_reconnect()
{
    // The events that would end the status bar's sync line and stop the
    // spinner may have been lost. A sync still running reports itself again
    // with its next progress event.
    accounts_spinner.hide();
    finish_refresh_queue();
    load_accounts();
    if (active_kind !== null)
    {
        schedule_background_merge();
    }
}

function start_sse()
{
    // UI contract: background refreshes, including scheduled syncs and IMAP
    // IDLE notifications, never reload the message list or the reader panel.
    // When a sync touches the active view, the list is merged in the
    // background, and rows only move while the user is away. See
    // merge_messages. Clicking the account or folder is the manual reload.
    clearTimeout(sse_keepalive_timeout);
    if (sse !== null)
    {
        sse.close();
        sse_needs_resync = true;
    }
    sse = new EventSource("/sse");

    // The browser reopens a dropped stream on its own, and fires open again
    // each time it does.
    sse.onopen = function()
    {
        set_server_connected(true);
        reset_sse_keepalive_timeout();
        if (sse_needs_resync)
        {
            sse_needs_resync = false;
            resync_after_reconnect();
        }
    };

    sse.onerror = function()
    {
        sse_needs_resync = true;
        set_server_connected(false);
    };

    reset_sse_keepalive_timeout();
    // Armed now, not only on the first keepalive, so a stream that never
    // delivers one is still restarted.
    reset_sse_watchdog();

    sse.addEventListener("account_refresh_started", function(event)
    {
        accounts_spinner.show();
        let payload = null;
        try
        {
            payload = JSON.parse(event.data);
        }
        catch (exc)
        {
            return;
        }
        begin_refresh_status(payload);
    });

    sse.addEventListener("account_refresh_progress", function(event)
    {
        let payload = null;
        try
        {
            payload = JSON.parse(event.data);
        }
        catch (exc)
        {
            return;
        }
        update_refresh_status(payload);
        if (payload.stage === "folders" || payload.stage === "folder_finished")
        {
            clearTimeout(accounts_reload_timeout);
            accounts_reload_timeout = setTimeout(load_accounts, 500);
        }
    });

    sse.addEventListener("account_refresh_finished", function(event)
    {
        const payload = JSON.parse(event.data);
        if (payload.error)
        {
            console.warn(payload.error);
        }
        finish_refresh_status(payload);
        load_accounts();
        if (account_in_active_view(payload.account_id))
        {
            schedule_background_merge();
        }
    });

    sse.addEventListener("folder_sync_started", function(event)
    {
        let payload = null;
        try
        {
            payload = JSON.parse(event.data);
        }
        catch (exc)
        {
            return;
        }
        begin_refresh_status({
            id: payload.account_id,
            display_name: payload.account_name,
        });
        update_refresh_status(Object.assign(
            {},
            payload,
            {stage: "folder_start", index: 0, total: 1}
        ));
    });

    sse.addEventListener("folder_sync_progress", function(event)
    {
        let payload = null;
        try
        {
            payload = JSON.parse(event.data);
        }
        catch (exc)
        {
            return;
        }
        update_refresh_status(payload);
    });

    sse.addEventListener("folder_sync_finished", function(event)
    {
        const payload = JSON.parse(event.data);
        if (payload.error)
        {
            console.warn(payload.error);
        }
        finish_refresh_status(payload);
        load_accounts();
        if (account_in_active_view(payload.account_id))
        {
            schedule_background_merge();
        }
    });

    sse.addEventListener("outbox_started", function(event)
    {
        let payload = null;
        try
        {
            payload = JSON.parse(event.data);
        }
        catch (exc)
        {
            return;
        }
        refresh_status = {
            account_id: payload.account_id,
            name: status_account_name(payload.account_id),
            stage: "outbox_start",
            folder_name: "",
            done: 0,
            total: 0,
            index: 0,
            error: null,
        };
        render_status_bar();
    });

    sse.addEventListener("outbox_progress", function(event)
    {
        let payload = null;
        try
        {
            payload = JSON.parse(event.data);
        }
        catch (exc)
        {
            return;
        }
        update_refresh_status(payload);
    });

    sse.addEventListener("outbox_finished", function(event)
    {
        let payload = null;
        try
        {
            payload = JSON.parse(event.data);
        }
        catch (exc)
        {
            return;
        }
        if (payload.error)
        {
            console.warn(payload.error);
        }
        finish_refresh_status(payload);
        load_accounts();
        refresh_visible_pending_states(payload.account_id);
        // Do not reload the message list or the reader here. Flushing is a
        // background operation, like a scheduled refresh. The user's
        // selection, scroll position, and open message must survive a queued
        // read/move/delete being sent to the server, so the list is merged.
        if (account_in_active_view(payload.account_id))
        {
            schedule_background_merge();
        }
    });

    sse.addEventListener("pending_discarded", function(event)
    {
        let payload = null;
        try
        {
            payload = JSON.parse(event.data);
        }
        catch (exc)
        {
            return;
        }
        if (payload.error)
        {
            console.warn(payload.error);
        }
        load_accounts(function()
        {
            if (account_in_active_view(payload.account_id))
            {
                merge_messages("user");
            }
        });
    });

    sse.addEventListener("idle_state", function(event)
    {
        let payload = null;
        try
        {
            payload = JSON.parse(event.data);
        }
        catch (exc)
        {
            return;
        }
        if (payload.state === "retrying" || payload.state === "unsupported")
        {
            console.warn(
                `IMAP IDLE for ${payload.account_name || payload.account_id}:`,
                payload.state,
                payload.detail || ""
            );
        }
    });

    sse.addEventListener("account_refresh_queue_finished", function()
    {
        accounts_spinner.hide();
        finish_refresh_queue();
        load_accounts();
    });

    sse.addEventListener("keepalive", function()
    {
        set_server_connected(true);
        reset_sse_watchdog();
        reset_sse_keepalive_timeout();
    });
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// PAGE LOAD

function figure_initial_selection()
{
    if (window.location.pathname === "/all")
    {
        select_all_accounts();
        return;
    }
    const folder_match = window.location.pathname.match(/^\/folder\/(\d+)/);
    const account_match = window.location.pathname.match(/^\/account\/(\d+)/);

    if (folder_match)
    {
        const folder = find_folder(folder_match[1]);
        if (folder)
        {
            select_folder(folder.id);
            return;
        }
    }
    if (account_match)
    {
        const account = find_account(account_match[1]);
        if (account)
        {
            select_account(account.id);
            return;
        }
    }

    select_all_accounts();
}

function on_pageload()
{
    accounts_element = document.getElementById("account_list");
    messages_element = document.getElementById("message_list");
    filter_input = document.getElementById("filter_input");

    accounts_spinner = new spinners.Spinner(document.getElementById("accounts_loading_spinner"));
    news_spinner = new spinners.Spinner(document.getElementById("news_loading_spinner"));
    status_spinner = new spinners.Spinner(document.getElementById("status_spinner"));
    status_text_element = document.getElementById("status_text");
    status_detail_element = document.getElementById("status_detail");
    status_timestamp_element = document.getElementById("status_timestamp");
    init_connection_detection();
    init_away_detection();
    init_shift_warnings();
    init_deletion_fading();
    update_status_timestamp();

    reader = new MessageReader(
        document.getElementById("reader"),
        {on_read: mark_message_read}
    );

    context_menu = document.getElementById("mail_contextmenu");
    context_title = document.getElementById("context_title");
    context_refresh_button = document.getElementById("context_refresh_button");
    context_retry_pending_button = document.getElementById("context_retry_pending_button");
    context_discard_pending_button = document.getElementById("context_discard_pending_button");
    context_settings_link = document.getElementById("context_settings_link");
    if (!context_retry_pending_button || !context_discard_pending_button)
    {
        console.warn(
            "The page is missing the pending-queue context menu controls. " +
            "Restart the BringMail server and refresh the page to load the current template."
        );
    }

    message_context_menu = document.getElementById("message_contextmenu");
    message_context_title = document.getElementById("message_context_title");
    message_context_read_button = document.getElementById("message_context_read_button");
    message_context_unread_button = document.getElementById("message_context_unread_button");
    message_context_delete_button = document.getElementById("message_context_delete_button");
    message_context_restore_button = document.getElementById("message_context_restore_button");
    message_context_move_list = document.getElementById("message_context_move_list");

    messages_element.addEventListener("click", on_messages_click);
    messages_element.addEventListener("dblclick", on_messages_dblclick);
    messages_element.addEventListener("contextmenu", on_messages_contextmenu);
    messages_element.addEventListener("scroll", maybe_load_more_messages);
    messages_element.addEventListener("dragstart", on_messages_dragstart);
    messages_element.addEventListener("dragend", on_messages_dragend);
    accounts_element.addEventListener("dragover", on_accounts_dragover);
    accounts_element.addEventListener("dragleave", on_accounts_dragleave);
    accounts_element.addEventListener("drop", on_accounts_drop);

    message_context_read_button.addEventListener("click", function()
    {
        contextmenus.hide_open_menus();
        mark_selected(true, message_context_ids);
    });
    message_context_unread_button.addEventListener("click", function()
    {
        contextmenus.hide_open_menus();
        mark_selected(false, message_context_ids);
    });
    message_context_delete_button.addEventListener("click", function()
    {
        contextmenus.hide_open_menus();
        delete_messages(message_context_ids);
    });
    message_context_restore_button.addEventListener("click", function()
    {
        contextmenus.hide_open_menus();
        restore_messages(message_context_ids);
    });

    document.getElementById("refresh_all_button").addEventListener("click", refresh_all);

    filter_input.addEventListener("input", function()
    {
        clearTimeout(dynamic_filter_timeout);
        dynamic_filter_timeout = setTimeout(apply_filter, 200);
    });

    context_refresh_button.addEventListener("click", function()
    {
        contextmenus.hide_open_menus();
        if (!context_target)
        {
            return;
        }
        if (context_target.kind === "folder")
        {
            api.folders.refresh(context_target.id, function(response)
            {
                if (!api_was_ok(response))
                {
                    show_api_error(response);
                }
            });
        }
        else
        {
            refresh_account(context_target.account_id);
        }
    });

    if (context_retry_pending_button)
    {
        context_retry_pending_button.addEventListener("click", function()
        {
            contextmenus.hide_open_menus();
            if (!context_target)
            {
                return;
            }
            retry_pending_actions(context_target.account_id);
        });
    }

    if (context_discard_pending_button)
    {
        context_discard_pending_button.addEventListener("click", function()
        {
            contextmenus.hide_open_menus();
            if (!context_target)
            {
                return;
            }
            discard_pending_actions(context_target.account_id);
        });
    }

    accounts_element.addEventListener("contextmenu", function(event)
    {
        const folder = event.target.closest(".folder");
        if (folder)
        {
            show_account_contextmenu(
                event,
                "folder",
                folder.dataset.folderId,
                folder.dataset.accountId,
                folder.querySelector(".title").textContent
            );
            return;
        }
        const header = event.target.closest(".account_header");
        if (header)
        {
            const account = find_account(header.dataset.accountId);
            if (account)
            {
                show_account_contextmenu(
                    event,
                    "account",
                    account.id,
                    account.id,
                    account.display_name
                );
            }
        }
    });

    hotkeys.register_hotkey("ctrl a", select_all_visible, "Select all visible messages.");
    hotkeys.register_hotkey("arrowup", function(event)
    {
        navigate(-1);
    }, "Previous message.");
    hotkeys.register_hotkey("arrowdown", function(event)
    {
        navigate(1);
    }, "Next message.");
    hotkeys.register_hotkey("shift arrowup", function(event)
    {
        shift_select_neighbor(-1);
    }, "Extend selection to the previous message.");
    hotkeys.register_hotkey("shift arrowdown", function(event)
    {
        shift_select_neighbor(1);
    }, "Extend selection to the next message.");
    hotkeys.register_hotkey("delete", function(event)
    {
        delete_selected();
    }, "Delete selected messages.");
    hotkeys.register_help("Click a message to select it. Ctrl-click toggles; Shift-click selects a range.");
    hotkeys.register_help("Double-click a message to open it in a new tab.");
    hotkeys.register_help("Right-click a message for read, delete, and move actions.");
    hotkeys.register_help("Right-click an account or folder for refresh and settings.");

    load_accounts(function()
    {
        figure_initial_selection();
    });
    start_sse();
}

document.addEventListener("DOMContentLoaded", on_pageload);
