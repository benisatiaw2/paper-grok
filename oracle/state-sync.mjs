// Sinkron state bot ke repo GitHub (Render free: disk ephemeral saat restart).
// Env: GITHUB_TOKEN, GITHUB_REPO (owner/repo). Tanpa env itu, script diam saja.
import fs from 'node:fs';
import path from 'node:path';

const TOKEN = process.env.GITHUB_TOKEN;
const REPO = process.env.GITHUB_REPO;
const STATE_PATH = process.env.PAPER_STATE_PATH || '/data/state.json';
const DEC_DIR = process.env.DECISION_LOG_DIR || '/data/decisions';
const API = 'https://api.github.com';

if (!TOKEN || !REPO) {
  console.log('[state-sync] GITHUB_TOKEN/GITHUB_REPO tidak diset, sinkron nonaktif');
  process.exit(0);
}

const headers = {
  Authorization: `Bearer ${TOKEN}`,
  Accept: 'application/vnd.github+json',
  'User-Agent': 'paper-grok-state-sync',
};

async function getFile(remotePath) {
  const r = await fetch(`${API}/repos/${REPO}/contents/${remotePath}`, { headers });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`GET ${remotePath} -> ${r.status}`);
  const j = await r.json();
  return { sha: j.sha, content: Buffer.from(j.content, 'base64').toString('utf8') };
}

async function putFile(remotePath, content, sha) {
  const body = {
    message: `state-sync ${remotePath} ${new Date().toISOString()}`,
    content: Buffer.from(content).toString('base64'),
  };
  if (sha) body.sha = sha;
  const r = await fetch(`${API}/repos/${REPO}/contents/${remotePath}`, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`PUT ${remotePath} -> ${r.status}`);
  const j = await r.json();
  return j.content.sha;
}

const shaCache = new Map();

async function pull() {
  const remote = await getFile('state/state.json');
  if (remote) {
    fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
    // tulis atomik: tmp + rename, supaya bot tidak pernah membaca state setengah jadi
    const tmp = `${STATE_PATH}.tmp`;
    fs.writeFileSync(tmp, remote.content);
    fs.renameSync(tmp, STATE_PATH);
    shaCache.set('state/state.json', remote.sha);
    console.log('[state-sync] state dipulihkan dari GitHub');
  } else {
    console.log('[state-sync] belum ada state di GitHub, mulai segar');
  }
}

async function pushOne(localPath, remotePath) {
  if (!fs.existsSync(localPath)) return;
  const content = fs.readFileSync(localPath, 'utf8');
  let sha = shaCache.get(remotePath);
  if (!sha) {
    const remote = await getFile(remotePath).catch(() => null);
    sha = remote?.sha;
    if (remote && remote.content === content) {
      shaCache.set(remotePath, sha);
      return;
    }
  }
  const newSha = await putFile(remotePath, content, sha);
  shaCache.set(remotePath, newSha);
}

async function pushAll() {
  await pushOne(STATE_PATH, 'state/state.json');
  if (fs.existsSync(DEC_DIR)) {
    for (const f of fs.readdirSync(DEC_DIR)) {
      if (f.endsWith('.jsonl')) await pushOne(path.join(DEC_DIR, f), `state/decisions/${f}`);
    }
  }
}

const mode = process.argv[2];
if (mode === 'pull') {
  pull().catch((e) => console.error('[state-sync] pull gagal:', e.message));
} else {
  const loop = async () => {
    try {
      await pushAll();
    } catch (e) {
      console.error('[state-sync] push gagal:', e.message);
    }
    setTimeout(loop, 300_000);
  };
  loop();
}
