export type FileAction = 'include' | 'exclude';

export interface FileClassification {
  action: FileAction;
  reason: string;
}

export interface PackedFileBlock {
  relPath: string;
  domain: string;
  lines: number;
  rawBytes: number;
  formatted: string;
  formattedBytes: number;
}

export interface DomainShard {
  filename: string;
  domain: string;
  files: Array<{ relPath: string; lines: number; rawBytes: number }>;
  content: string;
  totalBytes: number;
}

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.ico',
  '.webp',
  '.bmp',
  '.svg',
  '.pdf',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.otf',
  '.jar',
  '.war',
  '.wasm',
  '.so',
  '.a',
  '.o',
  '.dylib',
  '.dll',
  '.exe',
  '.bin',
  '.pyc',
  '.pyo',
  '.class',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.bz2',
  '.xz',
  '.7z',
  '.mp3',
  '.mp4',
  '.mov',
  '.wav',
]);

const LOCKFILES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'cargo.lock',
  'poetry.lock',
  'pipfile.lock',
  'composer.lock',
  'gemfile.lock',
  'go.sum',
]);

const FIXTURE_EXTENSIONS = new Set(['.out', '.ans', '.po', '.mo', '.dat', '.data', '.csv', '.tsv']);

export function normalizePosixPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+/, '');
}

export function isInsideAnyPrefix(relPath: string, prefixes: string[]): boolean {
  const norm = normalizePosixPath(relPath);
  return prefixes.some((rawPrefix) => {
    const prefix = normalizePosixPath(rawPrefix).replace(/\/+$/, '');
    if (!prefix) return false;
    return norm === prefix || norm.startsWith(`${prefix}/`);
  });
}

export function classifyFile(
  rawRelPath: string,
  sizeBytes: number,
  hasNullByte: boolean,
  excludedDirs: Set<string>,
  zoomDirs: string[] = [],
  maxFileBytes = 350 * 1024
): FileClassification {
  const relPath = normalizePosixPath(rawRelPath);
  const segments = relPath.split('/');
  const topDir = segments.length > 1 ? segments[0] : '';
  const basename = segments[segments.length - 1].toLowerCase();
  const extMatch = basename.match(/(\.[a-z0-9]+)$/);
  const ext = extMatch ? extMatch[1] : '';

  if (
    segments.includes('.git') ||
    segments.includes('node_modules') ||
    segments.includes('dist') ||
    segments.includes('build')
  ) {
    return { action: 'exclude', reason: 'generated/vendor' };
  }

  if (basename.endsWith('.min.js') || basename.endsWith('.min.css') || ext === '.map') {
    return { action: 'exclude', reason: 'generated/minified' };
  }

  if (LOCKFILES.has(basename)) {
    return { action: 'exclude', reason: 'lockfile' };
  }

  if (hasNullByte || BINARY_EXTENSIONS.has(ext)) {
    return { action: 'exclude', reason: 'binary/asset' };
  }

  if (
    FIXTURE_EXTENSIONS.has(ext) ||
    relPath.includes('/expected/') ||
    relPath.includes('/__snapshots__/') ||
    (relPath.includes('/data/') && (ext === '.txt' || ext === '.tbl' || ext === '.xml'))
  ) {
    return { action: 'exclude', reason: 'fixture/i18n' };
  }

  if (topDir && excludedDirs.has(topDir) && !isInsideAnyPrefix(relPath, zoomDirs)) {
    return { action: 'exclude', reason: `layered-dir:${topDir}` };
  }

  if (sizeBytes > maxFileBytes) {
    return { action: 'exclude', reason: `oversized>${Math.round(maxFileBytes / 1024)}KB` };
  }

  return { action: 'include', reason: 'source' };
}

export function assignDomain(rawRelPath: string, zoomDirs: string[] = []): string {
  const relPath = normalizePosixPath(rawRelPath);

  for (const rawZoom of zoomDirs) {
    const zoom = normalizePosixPath(rawZoom).replace(/\/+$/, '');
    if (zoom && (relPath === zoom || relPath.startsWith(`${zoom}/`))) {
      const safe = zoom.replace(/[^a-zA-Z0-9]+/g, '_').toUpperCase();
      return `ZOOM_${safe}`;
    }
  }

  const segments = relPath.split('/');
  if (segments.length === 1) {
    return 'ROOT_CI_CONFIG';
  }

  const top = segments[0];
  if (['.github', 'ci', 'concourse', 'config', '.abi-check', 'hooks'].includes(top)) {
    return 'ROOT_CI_CONFIG';
  }

  const sub = segments[1] ?? '';
  if (sub === 'test' || sub === 'tests' || sub === '__tests__') {
    return `${top.replace(/[^a-zA-Z0-9]+/g, '_').toUpperCase()}_TESTS`;
  }

  if (top === 'gpAux' || top === 'doc' || top === 'docs') {
    return 'AUX_AND_DOCS';
  }

  return top.replace(/[^a-zA-Z0-9]+/g, '_').toUpperCase();
}

export function formatFileBlock(relPath: string, content: string): {
  formatted: string;
  lines: number;
  formattedBytes: number;
} {
  const normalized = content.replace(/\r\n/g, '\n');
  const rawLines = normalized.split('\n');
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }
  const lineCount = rawLines.length;
  const rawBytes = Buffer.byteLength(content, 'utf-8');
  const sizeLabel =
    rawBytes < 1024 ? `${rawBytes} B` : `${(rawBytes / 1024).toFixed(1)} KB`;

  const numbered = rawLines.map((line, idx) => `${idx + 1}: ${line}`).join('\n');
  const header = [
    '================================================================================',
    `FILE: ${normalizePosixPath(relPath)} | LINES: 1-${lineCount} | SIZE: ${sizeLabel}`,
    '================================================================================',
  ].join('\n');

  const formatted = `${header}\n${numbered}\n\n`;
  return {
    formatted,
    lines: lineCount,
    formattedBytes: Buffer.byteLength(formatted, 'utf-8'),
  };
}

export function packDomainIntoShards(
  shardIndexStart: number,
  domain: string,
  blocks: PackedFileBlock[],
  maxShardBytes: number
): DomainShard[] {
  const sorted = [...blocks].sort((a, b) => a.relPath.localeCompare(b.relPath));
  const rawChunks: PackedFileBlock[][] = [];
  let current: PackedFileBlock[] = [];
  let currentBytes = 0;

  for (const block of sorted) {
    if (current.length > 0 && currentBytes + block.formattedBytes > maxShardBytes) {
      rawChunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(block);
    currentBytes += block.formattedBytes;
  }
  if (current.length > 0) {
    rawChunks.push(current);
  }

  const shards: DomainShard[] = [];
  const multiple = rawChunks.length > 1;

  rawChunks.forEach((chunk, idx) => {
    const num = String(shardIndexStart + idx).padStart(2, '0');
    const suffix = multiple ? `_part${idx + 1}` : '';
    const filename = `${num}_${domain}${suffix}.md`;
    const intro = `# DR Code Shard: ${domain}${multiple ? ` (Part ${idx + 1}/${rawChunks.length})` : ''}\n\n` +
      `> Files in this shard: ${chunk.length}\n\n`;
    const body = chunk.map((b) => b.formatted).join('');
    const full = `${intro}${body}`;
    shards.push({
      filename,
      domain,
      files: chunk.map((b) => ({
        relPath: b.relPath,
        lines: b.lines,
        rawBytes: b.rawBytes,
      })),
      content: full,
      totalBytes: Buffer.byteLength(full, 'utf-8'),
    });
  });

  return shards;
}

export interface CrossDomainLink {
  sourceFile: string;
  targets: string[];
}

export function extractCrossDomainLinks(
  files: Array<{ relPath: string; content: string }>,
  knownPaths: Set<string>,
  maxTargetsPerFile = 12
): CrossDomainLink[] {
  const results: CrossDomainLink[] = [];
  const pathTokenRegex =
    /(?:^|[\s"'`(=:])((?:\.\/)?(?:[a-zA-Z0-9._-]+\/)+[a-zA-Z0-9._-]+)(?=$|[\s"'`),:;])/gm;

  for (const file of files) {
    const norm = normalizePosixPath(file.relPath);
    const isEntrypoint =
      norm.startsWith('.github/workflows/') ||
      norm.startsWith('ci/') ||
      norm.startsWith('concourse/') ||
      /(?:^|\/)(?:GNUmakefile|Makefile|Dockerfile[^/]*|docker-compose[^/]*|package\.json|pyproject\.toml)$/.test(
        norm
      );

    if (!isEntrypoint) continue;

    const found = new Set<string>();
    let match: RegExpExecArray | null;
    pathTokenRegex.lastIndex = 0;

    while ((match = pathTokenRegex.exec(file.content)) !== null) {
      const candidate = match[1].replace(/^\.\//, '');
      if (candidate === norm) continue;
      if (knownPaths.has(candidate)) {
        found.add(candidate);
      } else {
        // Check directory prefix matches
        for (const kp of knownPaths) {
          if (kp.startsWith(`${candidate}/`)) {
            found.add(`${candidate}/`);
            break;
          }
        }
      }
      if (found.size >= maxTargetsPerFile) break;
    }

    if (found.size > 0) {
      results.push({
        sourceFile: norm,
        targets: [...found].sort(),
      });
    }
  }

  return results.sort((a, b) => a.sourceFile.localeCompare(b.sourceFile));
}

export interface ActiveMaintainer {
  author: string;
  commits: number;
  topDirs: string[];
}

export function parseActiveMaintainers(
  gitLogOutput: string,
  limit = 12,
  maxDirsPerAuthor = 3
): ActiveMaintainer[] {
  const byAuthor = new Map<string, { commits: number; dirTouches: Map<string, number> }>();
  let currentAuthor: string | null = null;

  for (const rawLine of gitLogOutput.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('AUTHOR:')) {
      const name = line.slice('AUTHOR:'.length).trim();
      if (!name) {
        currentAuthor = null;
        continue;
      }
      currentAuthor = name;
      const entry = byAuthor.get(name) ?? { commits: 0, dirTouches: new Map<string, number>() };
      entry.commits++;
      byAuthor.set(name, entry);
      continue;
    }

    if (!currentAuthor) continue;
    const entry = byAuthor.get(currentAuthor);
    if (!entry) continue;
    const norm = normalizePosixPath(line);
    const parts = norm.split('/');
    const dirKey =
      parts.length > 2 ? `${parts[0]}/${parts[1]}` : parts.length === 2 ? parts[0] : '(root)';
    entry.dirTouches.set(dirKey, (entry.dirTouches.get(dirKey) ?? 0) + 1);
  }

  return [...byAuthor.entries()]
    .sort((a, b) => b[1].commits - a[1].commits || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([author, stats]) => ({
      author,
      commits: stats.commits,
      topDirs: [...stats.dirTouches.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, maxDirsPerAuthor)
        .map(([dir]) => dir),
    }));
}

