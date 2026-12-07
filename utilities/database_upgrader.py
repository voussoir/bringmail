'''
Apply pending schema upgrades to a BringMail database.

Pass the directory containing bringmail.db as an argument. BringMail must not
be running while the upgrade is applied.

Adding a migration
------------------
1. Change the schema in bringmail/constants.py DB_INIT.
2. Increment constants.DATABASE_VERSION.
3. Add a function here, for example:

    @register
    def upgrade_4_to_5(data_directory):
        log.info('Upgrading 4 to 5.')
        sql = sqlite3.connect(data_directory.with_child('bringmail.db'), autocommit=True)
        try:
            sql.executescript(\'\'\'
            PRAGMA foreign_keys = off;
            BEGIN IMMEDIATE;
            ------------------------------------------------------------------------------------------------
            ALTER TABLE messages ADD COLUMN example TEXT;
            ------------------------------------------------------------------------------------------------
            PRAGMA user_version = 5;
            COMMIT;
            PRAGMA foreign_keys = on;
            \'\'\')
        finally:
            sql.close()

Write the schema as it existed at that version directly in the migration. Do
not import BringMail objects or read the head schema, because both will keep
changing after the migration is written.

Each function runs inside one transaction of its own, with foreign key
enforcement disabled. A function must not commit or start a second transaction.
'''
import argparse
import re
import sqlite3
import sys

from voussoirkit import pathclass
from voussoirkit import sqlhelpers
from voussoirkit import vlogging

log = vlogging.get_logger(__name__, 'database_upgrader')

DATABASE_FILENAME = 'bringmail.db'

upgrade_functions = []

def register(function):
    upgrade_functions.append(function)
    return function

@register
def upgrade_1_to_2(data_directory):
    '''
    Add the offline pending-operations queue and the messages.local_deleted
    marker. The queue records the operation and the pre-state the user was
    looking at so a later flush can detect server divergence.
    '''
    log.info('Upgrading 1 to 2.')
    sql = sqlite3.connect(data_directory.with_child(DATABASE_FILENAME), autocommit=True)
    try:
        sql.executescript('''
        PRAGMA foreign_keys = off;
        BEGIN IMMEDIATE;
        ------------------------------------------------------------------------------------------------
        ALTER TABLE messages ADD COLUMN local_deleted BOOLEAN NOT NULL DEFAULT 0;

        CREATE TABLE pending_operations(
            id INTEGER PRIMARY KEY,
            account_id INT NOT NULL,
            folder_id INT NOT NULL,
            message_id INT,
            message_uid INT NOT NULL,
            message_uidvalidity INT,
            operation TEXT NOT NULL,
            enabled INT,
            base_folder_id INT,
            target_folder_id INT,
            target_keywords TEXT,
            base_modseq INT,
            observed TEXT,
            state TEXT NOT NULL,
            attempts INT NOT NULL,
            next_attempt INT NOT NULL,
            last_error TEXT,
            created INT NOT NULL,
            updated INT NOT NULL,
            FOREIGN KEY(account_id) REFERENCES accounts(id) ON DELETE CASCADE,
            FOREIGN KEY(folder_id) REFERENCES folders(id) ON DELETE CASCADE
        );

        CREATE INDEX index_pending_ops_account_state ON pending_operations(account_id, state);
        CREATE INDEX index_pending_ops_message ON pending_operations(message_id);
        CREATE INDEX index_pending_ops_folder_state ON pending_operations(folder_id, state);
        ------------------------------------------------------------------------------------------------
        PRAGMA user_version = 2;
        COMMIT;
        PRAGMA foreign_keys = on;
        ''')
    finally:
        sql.close()

@register
def upgrade_2_to_3(data_directory):
    '''
    Add offline accounts. Existing accounts become online accounts. The
    connection columns become nullable because offline accounts must store no
    host, port, username, or password, and a CHECK constraint enforces both
    shapes. A trigger keeps the offline flag immutable. The rebuild drops the
    table's indices and trigger, so this migration recreates them.
    '''
    log.info('Upgrading 2 to 3.')
    sql = sqlite3.connect(data_directory.with_child(DATABASE_FILENAME), autocommit=True)
    try:
        sql.executescript('''
        PRAGMA foreign_keys = off;
        BEGIN IMMEDIATE;
        ------------------------------------------------------------------------------------------------
        CREATE TABLE accounts_new(
            id INTEGER PRIMARY KEY,
            offline BOOLEAN NOT NULL DEFAULT 0,
            label TEXT,
            host TEXT,
            port INT,
            ssl BOOLEAN NOT NULL,
            starttls BOOLEAN NOT NULL,
            username TEXT,
            password TEXT,
            autorefresh_interval INT NOT NULL,
            ui_order_rank REAL NOT NULL,
            created INT NOT NULL,
            last_refresh INT NOT NULL,
            last_refresh_attempt INT NOT NULL,
            last_refresh_error TEXT,
            CONSTRAINT accounts_offline_connection CHECK (
                (
                    offline = 0 AND
                    host IS NOT NULL AND
                    port IS NOT NULL AND
                    username IS NOT NULL AND
                    password IS NOT NULL
                )
                OR
                (
                    offline = 1 AND
                    host IS NULL AND
                    port IS NULL AND
                    username IS NULL AND
                    password IS NULL
                )
            )
        );

        INSERT INTO accounts_new (
            id, offline, label, host, port, ssl, starttls, username, password,
            autorefresh_interval, ui_order_rank, created, last_refresh,
            last_refresh_attempt, last_refresh_error
        )
        SELECT
            id, 0, label, host, port, ssl, starttls, username, password,
            autorefresh_interval, ui_order_rank, created, last_refresh,
            last_refresh_attempt, last_refresh_error
        FROM accounts;

        DROP TABLE accounts;
        ALTER TABLE accounts_new RENAME TO accounts;

        CREATE UNIQUE INDEX index_accounts_endpoint ON accounts(host, port, username);
        CREATE INDEX index_accounts_ui_order_rank ON accounts(ui_order_rank);

        CREATE TRIGGER accounts_offline_immutable
        BEFORE UPDATE OF offline ON accounts
        FOR EACH ROW
        WHEN NEW.offline != OLD.offline
        BEGIN
            SELECT RAISE(ABORT, 'An account cannot be converted between online and offline.');
        END;
        ------------------------------------------------------------------------------------------------
        PRAGMA user_version = 3;
        COMMIT;
        PRAGMA foreign_keys = on;
        ''')
    finally:
        sql.close()

@register
def upgrade_3_to_4(data_directory):
    '''
    Move the compressed message body to the end of the row and replace the
    list indexes with ones shaped for the current queries.

    The raw body is much larger than the metadata. Keeping it at the end lets
    a metadata-only SELECT read the row prefix without walking the body's
    overflow pages. The table is rebuilt because SQLite cannot reorder columns
    in place.

    The new indexes are partial because every list and count query filters on
    imap_deleted, and the unread indexes additionally cover seen.
    '''
    log.info('Upgrading 3 to 4.')
    sql = sqlite3.connect(data_directory.with_child(DATABASE_FILENAME), autocommit=True)
    try:
        sql.executescript('''
        PRAGMA foreign_keys = off;
        BEGIN IMMEDIATE;
        ------------------------------------------------------------------------------------------------
        CREATE TABLE messages_new(
            id INTEGER PRIMARY KEY,
            account_id INT NOT NULL,
            folder_id INT NOT NULL,
            uid INT NOT NULL,
            uidvalidity INT NOT NULL,
            body_fetched BOOLEAN NOT NULL,
            meta TEXT NOT NULL,
            meta_version INT NOT NULL,
            seen BOOLEAN NOT NULL,
            flagged BOOLEAN NOT NULL,
            answered BOOLEAN NOT NULL,
            imap_deleted BOOLEAN NOT NULL,
            draft BOOLEAN NOT NULL,
            keywords TEXT,
            modseq INT,
            size INT,
            local_deleted BOOLEAN NOT NULL DEFAULT 0,
            subject TEXT GENERATED ALWAYS AS (json_extract(meta, '$.subject')) VIRTUAL,
            from_name TEXT GENERATED ALWAYS AS (json_extract(meta, '$.from[0].name')) VIRTUAL,
            from_addr TEXT GENERATED ALWAYS AS (json_extract(meta, '$.from[0].addr')) VIRTUAL,
            date_unix INT GENERATED ALWAYS AS (json_extract(meta, '$.date_unix')) VIRTUAL,
            message_id TEXT GENERATED ALWAYS AS (json_extract(meta, '$.message_id')) VIRTUAL,
            has_attachments INT GENERATED ALWAYS AS (json_extract(meta, '$.has_attachments')) VIRTUAL,
            raw BLOB,
            raw_codec INT NOT NULL,
            FOREIGN KEY(folder_id) REFERENCES folders(id) ON DELETE CASCADE,
            FOREIGN KEY(account_id) REFERENCES accounts(id) ON DELETE CASCADE
        );

        INSERT INTO messages_new (
            id, account_id, folder_id, uid, uidvalidity, body_fetched, meta,
            meta_version, seen, flagged, answered, imap_deleted, draft,
            keywords, modseq, size, local_deleted, raw, raw_codec
        )
        SELECT
            id, account_id, folder_id, uid, uidvalidity, body_fetched, meta,
            meta_version, seen, flagged, answered, imap_deleted, draft,
            keywords, modseq, size, local_deleted, raw, raw_codec
        FROM messages;

        DROP TABLE messages;
        ALTER TABLE messages_new RENAME TO messages;

        CREATE UNIQUE INDEX index_messages_folder_uid ON messages(folder_id, uid);
        CREATE INDEX index_messages_folder_date_id ON messages(folder_id, date_unix DESC, id DESC) WHERE imap_deleted == 0;
        CREATE INDEX index_messages_account_date_id ON messages(account_id, date_unix DESC, id DESC) WHERE imap_deleted == 0;
        CREATE INDEX index_messages_folder_unread ON messages(folder_id, seen) WHERE imap_deleted == 0;
        CREATE INDEX index_messages_account_unread ON messages(account_id, folder_id) WHERE seen == 0 AND imap_deleted == 0;
        CREATE INDEX index_messages_folder_live ON messages(folder_id) WHERE imap_deleted == 0;
        CREATE INDEX index_messages_account_message_id ON messages(account_id, message_id);

        ANALYZE;
        ------------------------------------------------------------------------------------------------
        PRAGMA user_version = 4;
        COMMIT;
        PRAGMA foreign_keys = on;
        ''')
    finally:
        sql.close()

def _get_function_versions(function):
    match = re.search(r'upgrade_(\d+)_to_(\d+)', function.__name__)
    if match is None:
        raise ValueError(f'Bad upgrade function name: {function.__name__}')
    return (int(match.group(1)), int(match.group(2)))

def get_latest_version():
    '''
    Return the highest target version registered by an upgrade function.
    '''
    return max(_get_function_versions(function)[1] for function in upgrade_functions)

def upgrade_all(data_directory):
    '''
    Given the directory containing a bringmail database, apply all of the
    needed upgrade_x_to_y functions in order.
    '''
    data_directory = pathclass.Path(data_directory)
    db_file = data_directory.with_child(DATABASE_FILENAME)
    db_file.assert_is_file()
    sql = sqlite3.connect(db_file.absolute_path, autocommit=True)
    try:
        current_version = int(sql.execute('PRAGMA user_version').fetchone()[0])
        latest_version = get_latest_version()
        if current_version > latest_version:
            raise ValueError(
                f'Database version {current_version} is newer than the newest '
                f'upgrade in this upgrader ({latest_version}).'
            )
        for upgrade_function in upgrade_functions:
            (from_version, to_version) = _get_function_versions(upgrade_function)
            if from_version < current_version:
                continue
            sqlhelpers.assert_user_version(sql, from_version)
            upgrade_function(data_directory)
            sqlhelpers.assert_user_version(sql, to_version)
            current_version = to_version
    finally:
        sql.close()
    log.info(f'Upgrades finished at version {current_version}.')

def upgrade_all_argparse(args):
    upgrade_all(data_directory=args.data_directory)
    return 0

@vlogging.main_decorator(log=log)
def main(argv):
    parser = argparse.ArgumentParser(
        description='Apply pending schema upgrades to a BringMail database.',
    )

    parser.add_argument('data_directory')
    parser.set_defaults(func=upgrade_all_argparse)

    args = parser.parse_args(argv)
    return args.func(args)

if __name__ == '__main__':
    raise SystemExit(main(sys.argv[1:]))
