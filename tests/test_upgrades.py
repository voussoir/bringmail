import os
import sqlite3
import sys
import tempfile
import unittest

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)
UTILITIES_DIRECTORY = os.path.join(REPO_ROOT, 'utilities')
if UTILITIES_DIRECTORY not in sys.path:
    sys.path.insert(0, UTILITIES_DIRECTORY)

import database_upgrader

from bringmail import bringmaildb
from bringmail import constants
from bringmail import exceptions
from bringmail import objects

# The messages table as it existed before the version 4 migration.
MESSAGES_TABLE_V3 = '''
CREATE TABLE IF NOT EXISTS {table}(
    id INTEGER PRIMARY KEY,
    account_id INT NOT NULL,
    folder_id INT NOT NULL,
    uid INT NOT NULL,
    uidvalidity INT NOT NULL,
    raw BLOB,
    raw_codec INT NOT NULL,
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
    FOREIGN KEY(folder_id) REFERENCES folders(id) ON DELETE CASCADE,
    FOREIGN KEY(account_id) REFERENCES accounts(id) ON DELETE CASCADE
)
'''

MESSAGES_INDICES_V3 = (
    'CREATE UNIQUE INDEX IF NOT EXISTS index_messages_folder_uid ON messages(folder_id, uid);',
    'CREATE INDEX IF NOT EXISTS index_messages_folder_date ON messages(folder_id, date_unix DESC);',
    'CREATE INDEX IF NOT EXISTS index_messages_account_date ON messages(account_id, date_unix DESC);',
    'CREATE INDEX IF NOT EXISTS index_messages_folder_seen ON messages(folder_id, seen);',
    'CREATE INDEX IF NOT EXISTS index_messages_folder_flagged ON messages(folder_id, flagged);',
    'CREATE INDEX IF NOT EXISTS index_messages_account_message_id ON messages(account_id, message_id);',
)

# The accounts table as it existed before the version 3 migration.
ACCOUNTS_TABLE_V2 = '''
CREATE TABLE accounts(
    id INTEGER PRIMARY KEY,
    label TEXT,
    host TEXT NOT NULL,
    port INT NOT NULL,
    ssl BOOLEAN NOT NULL,
    starttls BOOLEAN NOT NULL,
    username TEXT NOT NULL,
    password TEXT NOT NULL,
    autorefresh_interval INT NOT NULL,
    ui_order_rank REAL NOT NULL,
    created INT NOT NULL,
    last_refresh INT NOT NULL,
    last_refresh_attempt INT NOT NULL,
    last_refresh_error TEXT
)
'''

class UpgradeTest(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.addCleanup(self.tempdir.cleanup)

    @property
    def database_path(self):
        return os.path.join(self.tempdir.name, 'bringmail.db')

    def make_database(self):
        db = bringmaildb.BringMailDB(
            data_directory=self.tempdir.name,
            create=True,
        )
        try:
            with db.transaction:
                account = db.add_account(
                    label='Test',
                    host='imap.example.com',
                    port=993,
                    ssl=True,
                    starttls=False,
                    username='user@example.com',
                    password='hunter2',
                )
                folder = db.add_folder(
                    account=account,
                    name='INBOX',
                    display_name='Inbox',
                    delimiter='/',
                    special_use=constants.SPECIAL_USE_INBOX,
                )
                db.add_message(
                    account=account,
                    folder=folder,
                    uid=1,
                    uidvalidity=1,
                    raw=None,
                    meta={
                        'subject': 'test',
                        'from': [],
                        'to': [],
                        'cc': [],
                        'date_unix': 1,
                        'message_id': '<test@example.com>',
                        'has_attachments': False,
                        'snippet': '',
                    },
                    size=0,
                )
        finally:
            db.close()

    def open_database(self):
        return bringmaildb.BringMailDB(
            data_directory=self.tempdir.name,
            create=False,
            skip_version_check=True,
        )

    def run_script(self, script):
        sql = sqlite3.connect(self.database_path, autocommit=True)
        try:
            sql.executescript(script)
        finally:
            sql.close()

    def rebuild_messages_to_v3(self):
        indices_sql = '\n'.join(MESSAGES_INDICES_V3)
        create_sql = MESSAGES_TABLE_V3.replace('{table}', 'messages_new')
        self.run_script(f'''
        PRAGMA foreign_keys = off;
        BEGIN IMMEDIATE;
        {create_sql};
        INSERT INTO messages_new (
            id, account_id, folder_id, uid, uidvalidity, raw, raw_codec,
            body_fetched, meta, meta_version, seen, flagged, answered,
            imap_deleted, draft, keywords, modseq, size, local_deleted
        )
        SELECT
            id, account_id, folder_id, uid, uidvalidity, raw, raw_codec,
            body_fetched, meta, meta_version, seen, flagged, answered,
            imap_deleted, draft, keywords, modseq, size, local_deleted
        FROM messages;
        DROP TABLE messages;
        ALTER TABLE messages_new RENAME TO messages;
        {indices_sql}
        PRAGMA user_version = 3;
        COMMIT;
        PRAGMA foreign_keys = on;
        ''')

    def test_latest_version_matches_constants(self):
        # The upgrader derives its head version from the registered functions.
        # constants.DATABASE_VERSION is what the application checks against,
        # so the two have to move together.
        self.assertEqual(
            database_upgrader.get_latest_version(),
            constants.DATABASE_VERSION,
        )

    def test_upgrade_1_to_2_creates_pending_queue(self):
        self.make_database()

        # Reshape the current database back to the version 1 schema so the
        # real migrations can be exercised.
        db = self.open_database()
        try:
            with db.transaction:
                db.execute_write('DROP TABLE IF EXISTS pending_operations')
                db.execute_write('ALTER TABLE messages DROP COLUMN local_deleted')
                db.pragma_write('user_version', 1)
        finally:
            db.close()

        database_upgrader.upgrade_all(data_directory=self.tempdir.name)

        db = self.open_database()
        try:
            self.assertEqual(db.pragma_read_one('user_version'), 4)
            self.assertEqual(db.pragma_read_all('foreign_key_check'), [])
            tables = [
                row['name']
                for row in db.select("SELECT name FROM sqlite_master WHERE type == 'table'")
            ]
            self.assertIn('pending_operations', tables)
            columns = [
                row['name']
                for row in db.pragma_read_all('table_xinfo("messages")')
            ]
            self.assertIn('local_deleted', columns)
            indexes = [
                row['name']
                for row in db.select("SELECT name FROM sqlite_master WHERE type == 'index'")
            ]
            self.assertIn('index_pending_ops_account_state', indexes)
            self.assertIn('index_pending_ops_message', indexes)
            self.assertEqual(db.select_one_value('SELECT COUNT(id) FROM messages'), 1)
            self.assertEqual(db.select_one_value('SELECT COUNT(id) FROM pending_operations'), 0)
            self.assertEqual(db.select_one_value('SELECT COUNT(id) FROM accounts'), 1)
        finally:
            db.close()

    def test_upgrade_2_to_3_adds_offline_account_support(self):
        self.make_database()

        db = self.open_database()
        try:
            account_id = db.select_one_value('SELECT id FROM accounts')
            db.pragma_write('foreign_keys', 'off')
            with db.transaction:
                db.execute_write('DROP TABLE accounts')
                db.execute_write(ACCOUNTS_TABLE_V2)
                db.execute_write(
                    '''
                    INSERT INTO accounts (
                        id, label, host, port, ssl, starttls, username,
                        password, autorefresh_interval, ui_order_rank, created,
                        last_refresh, last_refresh_attempt, last_refresh_error
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ''',
                    [
                        account_id,
                        'Test',
                        'imap.example.com',
                        993,
                        1,
                        0,
                        'user@example.com',
                        'hunter2',
                        900,
                        1,
                        1,
                        0,
                        0,
                        None,
                    ],
                )
                db.pragma_write('user_version', 2)
        finally:
            db.close()

        database_upgrader.upgrade_all(data_directory=self.tempdir.name)

        db = self.open_database()
        try:
            self.assertEqual(db.pragma_read_one('user_version'), 4)
            self.assertEqual(db.pragma_read_all('foreign_key_check'), [])
            columns = {
                row['name']: row
                for row in db.pragma_read_all('table_xinfo("accounts")')
            }
            self.assertIn('offline', columns)
            self.assertEqual(columns['offline']['dflt_value'], '0')
            self.assertEqual(columns['host']['notnull'], 0)
            self.assertEqual(columns['port']['notnull'], 0)
            self.assertEqual(columns['username']['notnull'], 0)
            self.assertEqual(columns['password']['notnull'], 0)

            triggers = [
                row['name']
                for row in db.select("SELECT name FROM sqlite_master WHERE type == 'trigger'")
            ]
            self.assertIn('accounts_offline_immutable', triggers)

            indexes = [
                row['name']
                for row in db.select("SELECT name FROM sqlite_master WHERE type == 'index'")
            ]
            self.assertIn('index_accounts_endpoint', indexes)

            account = db.get_account(account_id)
            self.assertFalse(account.offline)
            self.assertEqual(account.host, 'imap.example.com')
            self.assertEqual(account.username, 'user@example.com')
            self.assertEqual(db.select_one_value('SELECT COUNT(id) FROM folders'), 1)
            self.assertEqual(db.select_one_value('SELECT COUNT(id) FROM messages'), 1)

            with self.assertRaises(sqlite3.IntegrityError):
                with db.transaction:
                    db.execute_write(
                        'UPDATE accounts SET offline = 1 WHERE id == ?',
                        [account_id],
                    )
        finally:
            db.close()

    def test_upgrade_3_to_4_moves_raw_and_rebuilds_indexes(self):
        self.make_database()

        raw = (
            b'From: sender@example.com\r\n'
            b'Subject: migration body\r\n'
            b'Content-Type: text/plain; charset=utf-8\r\n'
            b'\r\n'
            b'Body survives the migration.\r\n'
        )
        meta = {
            'subject': 'migration body',
            'from': [{'name': 'Sender', 'addr': 'sender@example.com'}],
            'to': [],
            'cc': [],
            'date_unix': 2,
            'message_id': '<migration@example.com>',
            'has_attachments': False,
            'snippet': 'Body survives the migration.',
        }

        db = self.open_database()
        try:
            with db.transaction:
                account_id = db.select_one_value('SELECT id FROM accounts')
                folder_id = db.select_one_value('SELECT id FROM folders')
                account = db.get_account(account_id)
                folder = db.get_folder(folder_id)
                message = db.add_message(
                    account=account,
                    folder=folder,
                    uid=2,
                    uidvalidity=1,
                    raw=raw,
                    meta=meta,
                    size=len(raw),
                )
                message_id = message.id
        finally:
            db.close()

        # Put the messages table back into the version 3 shape so the real
        # migration is exercised instead of a no-op.
        self.rebuild_messages_to_v3()

        database_upgrader.upgrade_all(data_directory=self.tempdir.name)

        db = self.open_database()
        try:
            self.assertEqual(db.pragma_read_one('user_version'), 4)
            self.assertEqual(db.pragma_read_all('foreign_key_check'), [])
            columns = [
                row['name']
                for row in db.pragma_read_all('table_xinfo("messages")')
                if row['hidden'] == 0
            ]
            self.assertEqual(columns[-2:], ['raw', 'raw_codec'])
            self.assertEqual(columns[:5], ['id', 'account_id', 'folder_id', 'uid', 'uidvalidity'])

            indexes = {
                row['name']
                for row in db.select("SELECT name FROM sqlite_master WHERE type == 'index'")
            }
            for name in (
                    'index_messages_folder_uid',
                    'index_messages_folder_date_id',
                    'index_messages_account_date_id',
                    'index_messages_folder_unread',
                    'index_messages_account_unread',
                    'index_messages_folder_live',
                    'index_messages_account_message_id'):
                self.assertIn(name, indexes)
            for name in (
                    'index_messages_folder_date',
                    'index_messages_account_date',
                    'index_messages_folder_seen',
                    'index_messages_folder_flagged'):
                self.assertNotIn(name, indexes)

            message = db.get_message(message_id)
            self.assertEqual(
                db.decompress_raw(message.raw, message.raw_codec),
                raw,
            )

            db.caches[objects.Message].clear()
            preview = db.get_messages(folder=db.get_folder(folder_id), limit=10)[0]
            self.assertFalse(preview._raw_loaded)
            self.assertIn('Body survives the migration.', preview.get_body()['text'])
        finally:
            db.close()

    def test_upgrade_all_is_a_noop_for_current_database(self):
        self.make_database()
        database_upgrader.upgrade_all(data_directory=self.tempdir.name)

        db = self.open_database()
        try:
            self.assertEqual(
                db.pragma_read_one('user_version'),
                constants.DATABASE_VERSION,
            )
            self.assertEqual(db.pragma_read_all('foreign_key_check'), [])
        finally:
            db.close()

    def test_failed_upgrade_rolls_back(self):
        self.make_database()

        def upgrade_4_to_5(data_directory):
            sql = sqlite3.connect(
                data_directory.with_child('bringmail.db'),
                autocommit=True,
            )
            try:
                sql.executescript('''
                BEGIN IMMEDIATE;
                ALTER TABLE accounts ADD COLUMN test_upgrade_column TEXT;
                SELECT * FROM nonexistent_table;
                PRAGMA user_version = 5;
                COMMIT;
                ''')
            finally:
                sql.close()

        database_upgrader.upgrade_functions.append(upgrade_4_to_5)
        self.addCleanup(database_upgrader.upgrade_functions.remove, upgrade_4_to_5)

        with self.assertRaises(sqlite3.OperationalError):
            database_upgrader.upgrade_all(data_directory=self.tempdir.name)

        db = self.open_database()
        try:
            self.assertEqual(
                db.pragma_read_one('user_version'),
                constants.DATABASE_VERSION,
            )
            columns = [
                row['name']
                for row in db.pragma_read_all('table_xinfo("accounts")')
            ]
            self.assertNotIn('test_upgrade_column', columns)
        finally:
            db.close()

    def test_newer_database_is_rejected(self):
        self.make_database()

        db = self.open_database()
        try:
            with db.transaction:
                db.pragma_write('user_version', constants.DATABASE_VERSION + 1)
        finally:
            db.close()

        db = self.open_database()
        try:
            with self.assertRaises(exceptions.DatabaseTooNew):
                db._check_version()
        finally:
            db.close()

        with self.assertRaises(ValueError):
            database_upgrader.upgrade_all(data_directory=self.tempdir.name)

if __name__ == '__main__':
    unittest.main()
