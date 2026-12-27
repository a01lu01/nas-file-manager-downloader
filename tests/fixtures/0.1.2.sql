CREATE TABLE IF NOT EXISTS settings (
 id INTEGER PRIMARY KEY CHECK(id=1), config TEXT NOT NULL,
 global_pause INTEGER DEFAULT 0, gallery_pause INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS site_credentials (
 site TEXT PRIMARY KEY, revision TEXT NOT NULL, scope TEXT NOT NULL,
 entries INTEGER NOT NULL, updated REAL NOT NULL, invalid INTEGER DEFAULT 0,
 earliest_expiry INTEGER, last_verified REAL);
CREATE TABLE IF NOT EXISTS site_limits(site TEXT PRIMARY KEY, until REAL);
CREATE TABLE IF NOT EXISTS batches(id TEXT PRIMARY KEY, created REAL, receipt TEXT);
CREATE TABLE IF NOT EXISTS account_sources(
 id INTEGER PRIMARY KEY AUTOINCREMENT, author TEXT, handle TEXT, scope TEXT,
 target TEXT, media TEXT, checked REAL, generation INTEGER DEFAULT 0, dir_name TEXT,
 UNIQUE(author,scope,target,media));
CREATE TABLE IF NOT EXISTS tasks (
 id TEXT PRIMARY KEY, batch_id TEXT REFERENCES batches(id), created REAL, updated REAL,
 request_key TEXT UNIQUE, fingerprint TEXT, dedupe TEXT, url TEXT, site TEXT, kind TEXT, handle TEXT,
 mode TEXT, start REAL, end REAL, scope TEXT, auth TEXT, revision TEXT,
 generation INTEGER DEFAULT 0, account_id INTEGER REFERENCES account_sources(id), media TEXT, target TEXT, output TEXT,
 status TEXT, phase TEXT DEFAULT 'queued', reason TEXT, attempt TEXT, retries INTEGER DEFAULT 0,
 next_run REAL DEFAULT 0, pages INTEGER DEFAULT 0, cursor TEXT, speed REAL DEFAULT 0, received INTEGER DEFAULT 0,
 expected_items INTEGER);
CREATE INDEX IF NOT EXISTS queue ON tasks(status,created);
CREATE INDEX IF NOT EXISTS batch ON tasks(batch_id);
CREATE INDEX IF NOT EXISTS account_tasks ON tasks(account_id,generation);
CREATE TABLE IF NOT EXISTS task_items(
 task TEXT REFERENCES tasks(id) ON DELETE CASCADE, item TEXT, part TEXT, ordinal INTEGER,
 kind TEXT, published REAL, state TEXT, size INTEGER DEFAULT 0, hash TEXT, name TEXT, error TEXT, page INTEGER, retries INTEGER DEFAULT 0,
 PRIMARY KEY(task,item));
CREATE TABLE IF NOT EXISTS task_events(
 id INTEGER PRIMARY KEY, task TEXT REFERENCES tasks(id) ON DELETE CASCADE, at REAL,
 code TEXT, item TEXT);
CREATE INDEX IF NOT EXISTS events ON task_events(task,id);
CREATE TABLE IF NOT EXISTS publications(
 task TEXT REFERENCES tasks(id) ON DELETE CASCADE, part TEXT, path TEXT, manifest TEXT,
 state TEXT, PRIMARY KEY(task,part));
CREATE TABLE IF NOT EXISTS saved_media(
 target TEXT, author TEXT, item TEXT, path TEXT, hash TEXT, size INTEGER,
 PRIMARY KEY(target,author,item));
