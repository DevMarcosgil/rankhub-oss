// Release CI only. No credentials, network, signing or publishing.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function verifySource({ head, commit, tag, clean, version }) {
  if (typeof head !== 'string' || !/^[a-f0-9]{40}$/.test(head) || commit !== head || !clean) {
    throw new Error('Verify the committed mobile source before signing.');
  }
  if (!/^\d+\.\d+\.\d+$/.test(version) || (tag && tag !== 'ios-v' + version)) {
    throw new Error('Release tag does not match the mobile version.');
  }
  return head;
}

export function nextBuild(apple, project) {
  const counter = value => {
    if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value) + 1)) {
      throw new Error('Cannot verify both release counters.');
    }
    return Number(value);
  };
  return Math.max(5, counter(apple) + 1, counter(project) + 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, apple, project] = process.argv.slice(2);
  if (mode === 'number') console.log(nextBuild(apple, project));
  else if (mode === 'source') {
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
    const version = JSON.parse(readFileSync(new URL('../mobile/package.json', import.meta.url))).version;
    console.log(verifySource({
      head: git('rev-parse', 'HEAD'), commit: process.env.CM_COMMIT, tag: process.env.CM_TAG, version,
      clean: !git('status', '--porcelain', '--untracked-files=normal', '--', 'mobile', 'scripts', 'codemagic.yaml', 'public'),
    }));
  } else throw new Error('Expected source or number.');
}
