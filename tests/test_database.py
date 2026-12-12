import datetime
import os
import sqlite3
import sys
import tempfile
import unittest

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

import bringmail
from bringmail import bringmaildb
from bringmail import constants
from bringmail import exceptions
from bringmail import helpers

FIXTURE = os.path.join(os.path.dirname(__file__), 'fixtures', 'simple.eml')

class DatabaseTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with open(FIXTURE, 'rb') as handle:
            cls.raw = handle.read()

    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.db = bringmaildb.BringMailDB(
            data_directory=self.tempdir.name,
            create=True,
        )

    def tearDown(self):
        self.db.close()
        self.tempdir.cleanup()

    def make_account(self, **kwargs):
        values = {
            'label': 'Test account',
            'host': 'imap.example.com',
            'port': 993,
            'ssl': True,
            'starttls': False,
            'username': 'user@example.com',
            'password': 'hunter2',
            'autorefresh_interval': 900,
        }
        values.update(kwargs)
        with self.db.transaction:
            return self.db.add_account(**values)

    def make_folder(self, account, **kwargs):
        values = {
            'account': account,
            'name': 'INBOX',
            'display_name': 'Inbox',
            'delimiter': '/',
            'special_use': constants.SPECIAL_USE_INBOX,
        }
        values.update(kwargs)
        with self.db.transaction:
            return self.db.add_folder(**values)

    def make_message(self, account, folder, meta, **kwargs):
        values = {
            'account': account,
            'folder': folder,
            'uid': 1,
            'uidvalidity': 1,
            'raw': None,
            'meta': meta,
            'size': 0,
            'flags': {},
            'keywords': None,
            'modseq': None,
        }
        values.update(kwargs)
        with self.db.transaction:
            return self.db.add_message(**values)

    def test_sqlite_version(self):
        self.assertGreaterEqual(sqlite3.sqlite_version_info, constants.MINIMUM_SQLITE)
        self.assertEqual(self.db.pragma_read_one('user_version'), constants.DATABASE_VERSION)

    def test_page_size(self):
        self.assertEqual(constants.DEFAULT_PAGE_SIZE, 500)
        self.assertEqual(constants.MAX_PAGE_SIZE, 2500)

    def test_generated_columns_and_body(self):
        account = self.make_account()
        folder = self.make_folder(account)
        (message, meta) = helpers.parse_full_message(self.raw, size=len(self.raw))

        with self.db.transaction:
            stored = self.db.add_message(
                account=account,
                folder=folder,
                uid=42,
                uidvalidity=1,
                raw=self.raw,
                meta=meta,
                size=len(self.raw),
                flags={'seen': False, 'flagged': True},
            )

        row = self.db.select_one(
            '''
            SELECT id, subject, from_name, from_addr, date_unix, message_id, has_attachments
            FROM messages WHERE folder_id == ? AND uid == ?
            ''',
            [folder.id, 42],
        )
        self.assertIsNotNone(row)
        self.assertEqual(row['subject'], 'Hello ✓')
        self.assertEqual(row['from_name'], 'Alice Example')
        self.assertEqual(row['from_addr'], 'alice@example.com')
        self.assertEqual(
            row['date_unix'],
            int(datetime.datetime(2026, 1, 1, 12, 34, 56, tzinfo=datetime.timezone.utc).timestamp()),
        )
        self.assertTrue(row['has_attachments'])

        body = stored.get_body()
        self.assertIn('Hello <b>HTML</b> text.', body['html'])
        self.assertNotIn('<script', body['html'])
        self.assertEqual(len(body['attachments']), 1)

        account_json = account.jsonify(folders=True, unread_count=True)
        self.assertNotIn('password', account_json)
        self.assertEqual(account_json['folders'][0]['unread_count'], 1)
        self.assertEqual(account_json['folders'][0]['message_count'], 1)
        self.assertEqual(account_json['unread_count'], 1)

        messages = self.db.get_messages(folder=folder, limit=10)
        self.assertEqual(len(messages), 1)
        self.assertEqual(messages[0].id, stored.id)

    def test_flags_and_unread_counts(self):
        account = self.make_account()
        folder = self.make_folder(account)
        (message, meta) = helpers.parse_full_message(self.raw)
        with self.db.transaction:
            stored = self.db.add_message(
                account=account,
                folder=folder,
                uid=7,
                uidvalidity=1,
                raw=self.raw,
                meta=meta,
                size=len(self.raw),
                flags={'seen': False},
            )

        self.assertEqual(account.get_unread_count(), 1)
        self.assertEqual(folder.get_unread_count(), 1)

        stored._set_local_flag('seen', True)
        self.assertEqual(account.get_unread_count(), 0)
        self.assertEqual(folder.get_unread_count(), 0)

        stored._set_local_flag('seen', False)
        self.assertEqual(account.get_unread_count(), 1)

    def test_pagination(self):
        account = self.make_account()
        folder = self.make_folder(account)
        meta_template = {
            'subject': 'message',
            'from': [{'name': 'Alice', 'addr': 'alice@example.com'}],
            'to': [],
            'cc': [],
            'date_unix': 0,
            'message_id': '<x@example.com>',
            'has_attachments': False,
            'snippet': '',
        }
        stored = []
        for index in range(3):
            meta = dict(meta_template)
            meta['subject'] = f'message {index}'
            meta['date_unix'] = 100 * (index + 1)
            message = self.make_message(
                account,
                folder,
                meta,
                uid=10 + index,
                size=10,
            )
            stored.append(message)

        first_page = self.db.get_messages(folder=folder, limit=2)
        self.assertEqual([message.id for message in first_page], [stored[2].id, stored[1].id])

        second_page = self.db.get_messages(
            folder=folder,
            limit=2,
            before_date=first_page[-1].date_unix,
            before_id=first_page[-1].id,
        )
        self.assertEqual([message.id for message in second_page], [stored[0].id])

    def test_message_list_loads_body_lazily(self):
        account = self.make_account()
        folder = self.make_folder(account)
        (message, meta) = helpers.parse_full_message(self.raw)
        with self.db.transaction:
            self.db.add_message(
                account=account,
                folder=folder,
                uid=1,
                uidvalidity=1,
                raw=self.raw,
                meta=meta,
                size=len(self.raw),
            )

        self.db.caches[bringmail.objects.Message].clear()
        [preview] = self.db.get_messages(folder=folder, limit=10)
        self.assertFalse(preview._raw_loaded)
        self.assertTrue(preview.body_fetched)

        body = preview.get_body()
        self.assertTrue(preview._raw_loaded)
        self.assertIn('Hello plain text.', body['text'])

    def test_message_list_merges_folders_in_global_order(self):
        account = self.make_account()
        inbox = self.make_folder(account)
        sent = self.make_folder(
            account,
            name='Sent',
            display_name='Sent',
            special_use=constants.SPECIAL_USE_SENT,
        )
        for (folder, base_date) in ((inbox, 100), (sent, 200)):
            for index in range(4):
                meta = {
                    'subject': f'{folder.name}-{index}',
                    'from': [],
                    'to': [],
                    'cc': [],
                    'date_unix': base_date + index,
                    'message_id': f'<{folder.name}-{index}@example.com>',
                    'has_attachments': False,
                    'snippet': '',
                }
                self.make_message(account, folder, meta, uid=index + 1, size=0)

        folder_ids = [inbox.id, sent.id]
        first_page = self.db.get_messages(folder_ids=folder_ids, limit=3)
        self.assertEqual(
            [message.subject for message in first_page],
            ['Sent-3', 'Sent-2', 'Sent-1'],
        )

        second_page = self.db.get_messages(
            folder_ids=folder_ids,
            limit=3,
            before_date=first_page[-1].date_unix,
            before_id=first_page[-1].id,
        )
        self.assertEqual(
            [message.subject for message in second_page],
            ['Sent-0', 'INBOX-3', 'INBOX-2'],
        )
        self.assertFalse(
            {message.id for message in first_page} &
            {message.id for message in second_page}
        )

    def _make_dated_messages(self, account, folder, dates, *, prefix=None):
        prefix = prefix or folder.name
        messages = []
        for (index, date) in enumerate(dates):
            meta = {
                'subject': f'{prefix}-{index}',
                'from': [],
                'to': [],
                'cc': [],
                'date_unix': date,
                'message_id': f'<{prefix}-{index}@example.com>',
                'has_attachments': False,
                'snippet': '',
            }
            messages.append(self.make_message(account, folder, meta, uid=index + 1, size=0))
        return messages

    def _order_by_id(self, *messages):
        '''
        Message ids are random, so messages that share a date sort in an
        unpredictable order. Return them lowest id first so a test can name
        them in list order.
        '''
        return sorted(messages, key=lambda message: message.id)

    def test_since_bound_is_inclusive(self):
        account = self.make_account()
        folder = self.make_folder(account)
        # Two messages share date 200 so the id tiebreak is exercised.
        (a, b, c, d, e) = self._make_dated_messages(account, folder, [100, 200, 200, 300, 400])
        (b, c) = self._order_by_id(b, c)

        def ids(messages):
            return [message.id for message in messages]

        self.assertEqual(
            ids(self.db.get_messages(folder=folder, since_date=c.date_unix, since_id=c.id)),
            [e.id, d.id, c.id],
        )
        self.assertEqual(
            ids(self.db.get_messages(folder=folder, since_date=b.date_unix, since_id=b.id)),
            [e.id, d.id, c.id, b.id],
        )
        self.assertEqual(
            ids(folder.get_messages(since_date=a.date_unix, since_id=a.id)),
            [e.id, d.id, c.id, b.id, a.id],
        )
        # The limit still applies, newest first.
        self.assertEqual(
            ids(self.db.get_messages(folder=folder, limit=2, since_date=a.date_unix, since_id=a.id)),
            [e.id, d.id],
        )
        # A bound with only one of its two values is ignored.
        self.assertEqual(
            ids(self.db.get_messages(folder=folder, since_date=c.date_unix)),
            [e.id, d.id, c.id, b.id, a.id],
        )

    def test_since_and_before_bounds_combine(self):
        account = self.make_account()
        folder = self.make_folder(account)
        (a, b, c, d, e) = self._make_dated_messages(account, folder, [100, 200, 200, 300, 400])
        (b, c) = self._order_by_id(b, c)

        messages = self.db.get_messages(
            folder=folder,
            before_date=e.date_unix,
            before_id=e.id,
            since_date=b.date_unix,
            since_id=b.id,
        )
        self.assertEqual([message.id for message in messages], [d.id, c.id, b.id])

        messages = self.db.get_messages(
            folder=folder,
            limit=2,
            before_date=e.date_unix,
            before_id=e.id,
            since_date=b.date_unix,
            since_id=b.id,
        )
        self.assertEqual([message.id for message in messages], [d.id, c.id])

    def test_since_bound_across_merged_folders(self):
        account = self.make_account()
        inbox = self.make_folder(account)
        sent = self.make_folder(
            account,
            name='Sent',
            display_name='Sent',
            special_use=constants.SPECIAL_USE_SENT,
        )
        self._make_dated_messages(account, inbox, [100, 300, 500])
        sent_messages = self._make_dated_messages(account, sent, [200, 400, 600])

        messages = self.db.get_messages(
            folder_ids=[inbox.id, sent.id],
            since_date=sent_messages[1].date_unix,
            since_id=sent_messages[1].id,
        )
        self.assertEqual(
            [message.subject for message in messages],
            ['Sent-2', 'INBOX-2', 'Sent-1'],
        )

        messages = self.db.get_messages(
            account=account,
            since_date=sent_messages[1].date_unix,
            since_id=sent_messages[1].id,
        )
        self.assertEqual(
            [message.subject for message in messages],
            ['Sent-2', 'INBOX-2', 'Sent-1'],
        )

    def test_duplicate_account(self):
        self.make_account()
        with self.assertRaises(exceptions.DuplicateAccount):
            with self.db.transaction:
                self.db.add_account(
                    host='imap.example.com',
                    port=993,
                    ssl=True,
                    starttls=False,
                    username='user@example.com',
                    password='different',
                )

    def test_reorder_accounts(self):
        first = self.make_account(username='first@example.com')
        second = self.make_account(username='second@example.com')
        with self.db.transaction:
            offline = self.db.add_account(label='Offline', offline=True)

        self.assertEqual(
            [account.id for account in self.db.get_accounts()],
            [first.id, second.id, offline.id],
        )

        with self.db.transaction:
            ordered = self.db.reorder_accounts([offline.id, first.id, second.id])

        self.assertEqual(
            [account.id for account in ordered],
            [offline.id, first.id, second.id],
        )
        # Discard the cached objects so the order and ranks below come from the
        # database rather than from the instances the setters updated.
        self.db.clear_object_caches()
        self.assertEqual(
            [account.id for account in self.db.get_accounts()],
            [offline.id, first.id, second.id],
        )
        self.assertEqual(
            [account.ui_order_rank for account in self.db.get_accounts()],
            [1.0, 2.0, 3.0],
        )

    def test_reorder_accounts_requires_every_account(self):
        first = self.make_account(username='first@example.com')
        second = self.make_account(username='second@example.com')
        unknown_id = max(first.id, second.id) + 1

        with self.assertRaises(exceptions.InvalidAccount):
            with self.db.transaction:
                self.db.reorder_accounts([first.id])

        with self.assertRaises(exceptions.InvalidAccount):
            with self.db.transaction:
                self.db.reorder_accounts([first.id, first.id])

        with self.assertRaises(exceptions.InvalidAccount):
            with self.db.transaction:
                self.db.reorder_accounts([first.id, unknown_id])

        with self.assertRaises(exceptions.InvalidAccount):
            with self.db.transaction:
                self.db.reorder_accounts([])

        self.assertEqual(
            [account.id for account in self.db.get_accounts()],
            [first.id, second.id],
        )

    def test_account_aggregate_folders(self):
        account = self.make_account()
        inbox = self.make_folder(account)
        inbox_sub = self.make_folder(
            account,
            name='INBOX/Receipts',
            display_name='Receipts',
            special_use=None,
        )
        sent = self.make_folder(
            account,
            name='Sent',
            display_name='Sent',
            special_use=constants.SPECIAL_USE_SENT,
        )
        sent_sub = self.make_folder(
            account,
            name='Sent/2026',
            display_name='2026',
            special_use=None,
        )
        junk = self.make_folder(
            account,
            name='Junk',
            display_name='Junk',
            special_use=constants.SPECIAL_USE_JUNK,
        )
        trash = self.make_folder(
            account,
            name='Trash',
            display_name='Trash',
            special_use=constants.SPECIAL_USE_TRASH,
        )
        archive = self.make_folder(
            account,
            name='Archive',
            display_name='Archive',
            special_use=constants.SPECIAL_USE_ARCHIVE,
        )

        def message_meta(subject, date_unix):
            return {
                'subject': subject,
                'from': [],
                'to': [],
                'cc': [],
                'date_unix': date_unix,
                'message_id': f'<{subject}@example.com>',
                'has_attachments': False,
                'snippet': '',
            }

        self.make_message(account, inbox, message_meta('inbox', 1), uid=1)
        self.make_message(
            account, inbox_sub, message_meta('receipts', 2), uid=1,
            flags={'seen': True},
        )
        self.make_message(account, sent, message_meta('sent', 3), uid=1)
        self.make_message(account, sent_sub, message_meta('sent-year', 4), uid=1)
        self.make_message(account, junk, message_meta('junk', 5), uid=1)
        self.make_message(account, trash, message_meta('trash', 6), uid=1)
        self.make_message(account, archive, message_meta('archive', 7), uid=1)

        aggregate = account.get_aggregate_folders()
        self.assertEqual(
            {folder.name for folder in aggregate},
            {'INBOX', 'INBOX/Receipts', 'Sent', 'Sent/2026'},
        )
        messages = self.db.get_messages(
            folder_ids=[folder.id for folder in aggregate],
            limit=100,
        )
        self.assertEqual(
            {message.subject for message in messages},
            {'inbox', 'receipts', 'sent', 'sent-year'},
        )
        self.assertEqual(account.get_unread_count(), 3)
        self.assertEqual(account.jsonify(unread_count=True)['unread_count'], 3)

    def test_account_delete_cascades(self):
        account = self.make_account()
        folder = self.make_folder(account)
        meta = {
            'subject': 'message',
            'from': [],
            'to': [],
            'cc': [],
            'date_unix': 1,
            'message_id': None,
            'has_attachments': False,
            'snippet': '',
        }
        self.make_message(account, folder, meta, uid=1)

        with self.db.transaction:
            account.delete()

        self.assertEqual(self.db.select_one_value('SELECT COUNT(id) FROM accounts'), 0)
        self.assertEqual(self.db.select_one_value('SELECT COUNT(id) FROM folders'), 0)
        self.assertEqual(self.db.select_one_value('SELECT COUNT(id) FROM messages'), 0)
        with self.assertRaises(exceptions.NoSuchAccount):
            self.db.get_account(account.id)

    def test_offline_account_has_local_fields_and_folders(self):
        with self.db.transaction:
            account = self.db.add_account(
                label='Offline archive',
                offline=True,
            )

        self.assertTrue(account.offline)
        self.assertEqual(account.label, 'Offline archive')
        self.assertIsNone(account.host)
        self.assertIsNone(account.port)
        self.assertIsNone(account.username)
        self.assertIsNone(account.password)
        self.assertFalse(account.ssl)
        self.assertFalse(account.starttls)
        self.assertEqual(account.autorefresh_interval, 0)
        self.assertEqual(account.next_refresh, float('inf'))

        folders = {folder.name: folder for folder in account.get_folders()}
        self.assertEqual(set(folders), {'INBOX', 'Trash'})
        self.assertEqual(
            folders['INBOX'].special_use,
            constants.SPECIAL_USE_INBOX,
        )
        self.assertEqual(
            folders['Trash'].special_use,
            constants.SPECIAL_USE_TRASH,
        )
        self.assertEqual(
            folders['INBOX'].uidvalidity,
            constants.OFFLINE_UIDVALIDITY,
        )
        self.assertEqual(
            folders['Trash'].uidvalidity,
            constants.OFFLINE_UIDVALIDITY,
        )
        self.assertEqual(account.get_trash_folder().id, folders['Trash'].id)
        self.assertTrue(account.jsonify()['offline'])

    def test_offline_account_requires_label(self):
        for label in (None, '', '   '):
            with self.assertRaises(exceptions.InvalidAccount):
                with self.db.transaction:
                    self.db.add_account(label=label, offline=True)

    def test_offline_account_rejects_connection_fields(self):
        with self.assertRaises(exceptions.InvalidAccount):
            with self.db.transaction:
                self.db.add_account(
                    label='Offline',
                    offline=True,
                    host='imap.example.com',
                )
        with self.assertRaises(exceptions.InvalidAccount):
            with self.db.transaction:
                self.db.add_account(
                    label='Offline',
                    offline=True,
                    port=993,
                )
        with self.assertRaises(exceptions.InvalidAccount):
            with self.db.transaction:
                self.db.add_account(
                    label='Offline',
                    offline=True,
                    username='user@example.com',
                )
        with self.assertRaises(exceptions.InvalidAccount):
            with self.db.transaction:
                self.db.add_account(
                    label='Offline',
                    offline=True,
                    password='hunter2',
                )

    def test_database_enforces_offline_connection_shape(self):
        online = self.make_account()
        with self.db.transaction:
            offline = self.db.add_account(label='Offline', offline=True)

        with self.assertRaises(sqlite3.IntegrityError):
            with self.db.transaction:
                self.db.execute_write(
                    'UPDATE accounts SET host = NULL WHERE id == ?',
                    [online.id],
                )
        with self.assertRaises(sqlite3.IntegrityError):
            with self.db.transaction:
                self.db.execute_write(
                    "UPDATE accounts SET host = 'imap.example.com' WHERE id == ?",
                    [offline.id],
                )
        with self.assertRaises(sqlite3.IntegrityError):
            with self.db.transaction:
                self.db.execute_write(
                    'UPDATE accounts SET username = NULL WHERE id == ?',
                    [online.id],
                )
        with self.assertRaises(sqlite3.IntegrityError):
            with self.db.transaction:
                self.db.execute_write(
                    "UPDATE accounts SET password = 'x' WHERE id == ?",
                    [offline.id],
                )

    def test_database_prevents_offline_conversion(self):
        online = self.make_account()
        with self.db.transaction:
            offline = self.db.add_account(label='Offline', offline=True)

        with self.assertRaises(sqlite3.IntegrityError):
            with self.db.transaction:
                self.db.execute_write(
                    'UPDATE accounts SET offline = 1 WHERE id == ?',
                    [online.id],
                )
        with self.assertRaises(sqlite3.IntegrityError):
            with self.db.transaction:
                self.db.execute_write(
                    'UPDATE accounts SET offline = 0 WHERE id == ?',
                    [offline.id],
                )

    def test_offline_account_rejects_online_setters(self):
        with self.db.transaction:
            offline = self.db.add_account(label='Offline', offline=True)

        with self.assertRaises(exceptions.InvalidAccount):
            with self.db.transaction:
                offline.set_server(host='imap.example.com', port=993, ssl=True, starttls=False)
        with self.assertRaises(exceptions.InvalidAccount):
            with self.db.transaction:
                offline.set_username('user@example.com')
        with self.assertRaises(exceptions.InvalidAccount):
            with self.db.transaction:
                offline.set_password('hunter2')
        with self.assertRaises(exceptions.InvalidAccount):
            with self.db.transaction:
                offline.set_autorefresh_interval(900)
        with self.assertRaises(exceptions.InvalidAccount):
            with self.db.transaction:
                offline.set_label(None)

if __name__ == '__main__':
    unittest.main()
