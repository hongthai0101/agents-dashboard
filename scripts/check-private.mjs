/**
 * Looks for private words in everything this repository would publish: its files (tracked, or new and not ignored), their
 * paths, the branch name, and the messages of commits that aren't on the default branch yet. Run it before every push.
 *
 *   npm run check:private
 *
 * The words themselves are private too: keep them in configs/private-terms.txt (git-ignored), one per line, not case
 * sensitive: names of your companies, products, repositories, hosts, people. Lines that start with # are comments.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const LIST = 'configs/private-terms.txt';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] });
if (!existsSync(LIST)) {
  console.error(`No ${LIST}. Create it first, one private word per line (git ignores it).`);
  process.exit(2);
}
const terms = readFileSync(LIST, 'utf8').split('\n').map((l) => l.trim().toLowerCase()).filter((l) => l && !l.startsWith('#'));
const found = [];
const look = (where, text) => {
  text.split('\n').forEach((line, i) => {
    const l = line.toLowerCase();
    for (const t of terms) if (l.includes(t)) found.push(`${where}:${i + 1}: "${t}"`);
  });
};

for (const f of git('ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0').filter(Boolean)) {
  look(`path ${f}`, f);
  if (existsSync(f)) look(f, readFileSync(f, 'latin1')); // latin1: also finds words inside images and other binary files
}
look('branch name', git('rev-parse', '--abbrev-ref', 'HEAD'));
let base = 'origin/main';
try { base = git('symbolic-ref', '--short', 'refs/remotes/origin/HEAD').trim(); } catch { /* no origin/HEAD here */ }
try { look('commit messages', git('log', '--format=%an%n%ae%n%B', `${base}..HEAD`)); } catch { console.warn(`Can't compare with ${base}: commit messages were not checked.`); }

if (found.length) {
  console.error(`Private words found (${found.length}):\n${found.join('\n')}`);
  process.exit(1);
}
console.log(`None of the ${terms.length} private words found.`);
