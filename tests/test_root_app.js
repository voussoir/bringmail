"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const SOURCE_PATH = path.join(
    __dirname,
    "..",
    "frontends",
    "bringmail_flask",
    "static",
    "js",
    "root_app.js"
);
const SOURCE = fs.readFileSync(SOURCE_PATH, "utf8");

function run(context, code)
{
    return vm.runInContext(code, context);
}

function make_context()
{
    const context = vm.createContext({
        console: console,
        document: {
            addEventListener: function()
            {
            },
        },
    });
    run(context, SOURCE);
    run(context, `
        active_kind = "folder";
        active_id = 10;
        active_account_id = 1;
        active_folder_id = 10;
        accounts_data = [
            {
                id: 1,
                display_name: "One",
                folders: [
                    {
                        id: 10,
                        account_id: 1,
                        name: "INBOX",
                        delimiter: "/",
                        special_use: "\\\\Inbox",
                    },
                    {
                        id: 11,
                        account_id: 1,
                        name: "INBOX/Children",
                        delimiter: "/",
                        special_use: null,
                    },
                    {
                        id: 20,
                        account_id: 1,
                        name: "Junk",
                        delimiter: "/",
                        special_use: "\\\\Junk",
                    },
                ],
            },
        ];
        messages_data = [
            {
                id: 5,
                account_id: 1,
                folder_id: 10,
                subject: "A message",
                date_unix: 1,
                pending: null,
            },
        ];
    `);
    return context;
}

function stale_message()
{
    return {
        id: 5,
        account_id: 1,
        folder_id: 10,
        subject: "A message",
        date_unix: 1,
        pending: null,
    };
}

function pending_move(state)
{
    return {
        operation: "move",
        label: "Move to Junk",
        state: state || "pending",
        departure: {
            operation: "move",
            target_folder_id: 20,
        },
    };
}

function record_departure(context)
{
    run(context, "record_pending_move_departures([5], 20);");
    return run(context, "pending_move_departure_serial");
}

test("stale background merge does not bring back a row removed by a queued move", function()
{
    const context = make_context();
    const observed_serial = run(context, "pending_move_departure_serial");
    record_departure(context);
    const stale = stale_message();
    run(context, `reconcile_pending_move_departures_from_fresh(
        ${JSON.stringify([stale])},
        ${observed_serial},
        true
    );`);
    assert.equal(run(context, "pending_move_departures.size"), 1);
    assert.equal(
        run(context, `message_is_hidden_by_pending_move(${JSON.stringify(stale)})`),
        true
    );
});

test("server departure metadata covers a reload without local state", function()
{
    const context = make_context();
    const message = stale_message();
    message.pending = pending_move();
    assert.equal(
        run(context, `message_is_hidden_by_pending_move(${JSON.stringify(message)})`),
        true
    );

    run(context, "active_id = 20; active_folder_id = 20;");
    assert.equal(
        run(context, `message_is_hidden_by_pending_move(${JSON.stringify(message)})`),
        false
    );
});

test("a later merge clears the guard when another operation is pending instead", function()
{
    const context = make_context();
    const serial = record_departure(context);
    const message = stale_message();
    message.pending = {
        operation: "seen",
        label: "Mark read",
        state: "pending",
    };
    run(context, `reconcile_pending_move_departures_from_fresh(
        ${JSON.stringify([message])},
        ${serial},
        true
    );`);
    assert.equal(run(context, "pending_move_departures.size"), 0);
    assert.equal(
        run(context, `message_is_hidden_by_pending_move(${JSON.stringify(message)})`),
        false
    );
});

test("a failed move restores the row and clears the local departure", function()
{
    const context = make_context();
    const serial = record_departure(context);
    const message = stale_message();
    message.pending = pending_move("failed");
    delete message.pending.departure;
    run(context, `reconcile_pending_move_departures_from_fresh(
        ${JSON.stringify([message])},
        ${serial},
        true
    );`);
    assert.equal(run(context, "pending_move_departures.size"), 0);
    assert.equal(
        run(context, `message_is_hidden_by_pending_move(${JSON.stringify(message)})`),
        false
    );
});

test("a newer failed flag does not undo an older pending move departure", function()
{
    const context = make_context();
    const serial = record_departure(context);
    const message = stale_message();
    message.pending = {
        operation: "seen",
        label: "Mark read",
        state: "failed",
        departure: {
            operation: "move",
            target_folder_id: 20,
        },
    };
    run(context, `reconcile_pending_move_departures_from_fresh(
        ${JSON.stringify([message])},
        ${serial},
        true
    );`);
    assert.equal(run(context, "pending_move_departures.size"), 1);
    assert.equal(
        run(context, `message_is_hidden_by_pending_move(${JSON.stringify(message)})`),
        true
    );
});

test("a merge after a discarded move shows the row again", function()
{
    const context = make_context();
    const serial = record_departure(context);
    const message = stale_message();
    run(context, `reconcile_pending_move_departures_from_fresh(
        ${JSON.stringify([message])},
        ${serial},
        true
    );`);
    assert.equal(run(context, "pending_move_departures.size"), 0);
    assert.equal(
        run(context, `message_is_hidden_by_pending_move(${JSON.stringify(message)})`),
        false
    );
});

test("successful move clears the local departure when a merge omits the row", function()
{
    const context = make_context();
    const serial = record_departure(context);
    run(context, `reconcile_pending_move_departures_from_fresh(
        [],
        ${serial},
        true
    );`);
    assert.equal(run(context, "pending_move_departures.size"), 0);
});

test("an older response cannot clear a departure recorded while it was in flight", function()
{
    const context = make_context();
    const observed_serial = run(context, "pending_move_departure_serial");
    record_departure(context);
    run(context, `reconcile_pending_move_departures_from_fresh(
        [],
        ${observed_serial},
        true
    );`);
    assert.equal(run(context, "pending_move_departures.size"), 1);
});

test("moving into a folder that remains in the active view keeps the row", function()
{
    const context = make_context();
    run(context, "active_kind = 'account'; active_id = 1; active_account_id = 1;");
    const inside = stale_message();
    inside.pending = {
        operation: "move",
        label: "Move",
        state: "pending",
        departure: {
            operation: "move",
            target_folder_id: 11,
        },
    };
    assert.equal(
        run(context, `message_is_hidden_by_pending_move(${JSON.stringify(inside)})`),
        false
    );

    inside.pending.departure.target_folder_id = 20;
    assert.equal(
        run(context, `message_is_hidden_by_pending_move(${JSON.stringify(inside)})`),
        true
    );
});
