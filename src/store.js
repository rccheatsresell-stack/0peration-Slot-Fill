// Tiny JSON-file database. Point DATA_DIR at a Railway Volume so data survives redeploys.
const fs = require('fs');
const path = require('path');

const DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DIR, { recursive: true });
const FILE = path.join(DIR, 'db.json');

const db = {
  members: {},                                  // id -> { name, joinedAt, inviter, callMs, left }
  tribes: { main: [], fill: [], pvp: [] },       // tribe -> [userId]
  queue: [],                                    // [{ id, type: 'main'|'pvp', at, lastSeen }]
  channels: {},                                 // key -> channelId (channels the bot created)
  messages: {},                                 // key -> messageId (or {c, m})
};

try {
  Object.assign(db, JSON.parse(fs.readFileSync(FILE, 'utf8')));
} catch {
  /* first run */
}

let timer = null;
function write() {
  fs.writeFileSync(FILE + '.tmp', JSON.stringify(db));
  fs.renameSync(FILE + '.tmp', FILE);
}
function save() {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    write();
  }, 1000);
}
function saveNow() {
  if (timer) clearTimeout(timer);
  timer = null;
  write();
}

module.exports = { db, save, saveNow };
