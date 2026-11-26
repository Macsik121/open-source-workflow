import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  assignDomain,
  classifyFile,
  extractCrossDomainLinks,
  formatFileBlock,
  normalizePosixPath,
  packDomainIntoShards,
  parseActiveMaintainers,
  type ActiveMaintainer,
  type DomainShard,
  type PackedFileBlock,
} from './drPackCore';

interface CliOptions {
  repoPath: string;
  slug: string;
  github?: string;
  mode: 'auto' | 'full' | 'layered';
  excludeDirs: string[];
  zoomDirs: string[];
  maxShardMb: number;
  outDir: string;
  workspaceDir: string;
}

function parseArgs(argv: string[]): CliOptions {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key.startsWith('--') && i + 1 < argv.length) {
      args.set(key.slice(2), argv[i + 1]);
      i++;
    }
  }

  const repoPath = args.get('repo') ?? '/tmp/target-repo';
  const slug = args.get('slug') ?? path.basename(repoPath);
  const workspaceDir = path.resolve(process.cwd(), 'workspace');
  const outDir = args.get('out') ?? path.join(workspaceDir, 'dr-packs', slug);
  const modeRaw = (args.get('mode') ?? 'auto') as 'auto' | 'full' | 'layered';
  const excludeDirs = (args.get('exclude-dirs') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const zoomDirs = (args.get('zoom') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const maxShardMb = Number(args.get('max-mb') ?? '1.5');

  return {
    repoPath,
    slug,
    github: args.get('github'),
    mode: modeRaw,
    excludeDirs,
    zoomDirs,
    maxShardMb: Number.isFinite(maxShardMb) && maxShardMb >= 0.4 ? maxShardMb : 1.5,
    outDir,
    workspaceDir,
  };
}

function runGit(repoPath: string, gitArgs: string[]): string {
  return execFileSync('git', ['-C', repoPath, ...gitArgs], {
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function hasNullByteInHead(fullPath: string): boolean {
  const fd = fs.openSync(fullPath, 'r');
  try {
    const buf = Buffer.alloc(8192);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 0) return true;
    }
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

interface GitHubPulse {
  openIssues: Array<{ number: number; title: string; comments: number; createdAt: string; labels: string[] }>;
  openPrs: Array<{ number: number; title: string; base: string; author: string; association: string }>;
  closedStats: { total: number; merged: number; unmerged: number; extMerged: number; extUnmerged: number } | null;
  error?: string;
}

async function fetchGitHubPulse(githubRepo: string): Promise<GitHubPulse> {
  const headers: Record<string, string> = { 'User-Agent': 'oss-workbench-dr-packer' };
  const token = process.env.GITHUB_TOKEN?.trim();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const pulse: GitHubPulse = { openIssues: [], openPrs: [], closedStats: null };
  try {
    const [issuesRes, openPrsRes, closedPrsRes] = await Promise.all([
      fetch(`https://api.github.com/repos/${githubRepo}/issues?state=open&per_page=100`, { headers }),
      fetch(`https://api.github.com/repos/${githubRepo}/pulls?state=open&per_page=50`, { headers }),
      fetch(`https://api.github.com/repos/${githubRepo}/pulls?state=closed&per_page=100`, { headers }),
    ]);

    if (issuesRes.ok) {
      const raw = (await issuesRes.json()) as Array<{
        number: number;
        title: string;
        comments: number;
        created_at: string;
        labels?: Array<{ name: string }>;
        pull_request?: unknown;
      }>;
      pulse.openIssues = raw
        .filter((i) => !i.pull_request)
        .map((i) => ({
          number: i.number,
          title: i.title,
          comments: i.comments,
          createdAt: i.created_at.slice(0, 10),
          labels: (i.labels ?? []).map((l) => l.name),
        }));
    }

    if (openPrsRes.ok) {
      const raw = (await openPrsRes.json()) as Array<{
        number: number;
        title: string;
        base: { ref: string };
        user: { login: string };
        author_association: string;
      }>;
      pulse.openPrs = raw.map((p) => ({
        number: p.number,
        title: p.title,
        base: p.base.ref,
        author: p.user.login,
        association: p.author_association,
      }));
    }

    if (closedPrsRes.ok) {
      const raw = (await closedPrsRes.json()) as Array<{
        merged_at: string | null;
        author_association: string;
      }>;
      let merged = 0;
      let unmerged = 0;
      let extMerged = 0;
      let extUnmerged = 0;
      for (const p of raw) {
        const isExt = !['MEMBER', 'OWNER', 'COLLABORATOR'].includes(p.author_association);
        if (p.merged_at) {
          merged++;
          if (isExt) extMerged++;
        } else {
          unmerged++;
          if (isExt) extUnmerged++;
        }
      }
      pulse.closedStats = { total: raw.length, merged, unmerged, extMerged, extUnmerged };
    }
  } catch (err) {
    pulse.error = err instanceof Error ? err.message : 'GitHub API unavailable';
  }
  return pulse;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(opts.repoPath)) {
    throw new Error(`Repository path not found: ${opts.repoPath}`);
  }

  const branch = runGit(opts.repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  const headSha = runGit(opts.repoPath, ['rev-parse', '--short', 'HEAD']).trim();
  const headSubject = runGit(opts.repoPath, ['log', '-n', '1', '--format=%s']).trim();
  const headDate = runGit(opts.repoPath, ['log', '-n', '1', '--format=%ci']).trim();

  // Enumerate all files in HEAD with sizes (fast, zero network blob fetch)
  const treeLines = runGit(opts.repoPath, ['ls-tree', '-r', '-l', 'HEAD'])
    .split('\n')
    .filter(Boolean);

  const allEntries: Array<{ relPath: string; sizeBytes: number }> = [];
  const topDirStats = new Map<string, { files: number; bytes: number }>();
  const depth2Stats = new Map<string, { files: number; bytes: number }>();
  const knownPaths = new Set<string>();

  for (const line of treeLines) {
    // Format: "<mode> blob <sha> <size>\t<path>"
    const tabIdx = line.indexOf('\t');
    if (tabIdx === -1) continue;
    const metaParts = line.slice(0, tabIdx).trim().split(/\s+/);
    const sizeBytes = Number(metaParts[3]);
    let relPath = line.slice(tabIdx + 1).trim();
    if (relPath.startsWith('"') && relPath.endsWith('"')) {
      relPath = relPath.slice(1, -1);
    }
    relPath = normalizePosixPath(relPath);
    if (!Number.isFinite(sizeBytes)) continue;

    allEntries.push({ relPath, sizeBytes });
    knownPaths.add(relPath);

    const parts = relPath.split('/');
    const top = parts.length > 1 ? parts[0] : '(root)';
    const curTop = topDirStats.get(top) ?? { files: 0, bytes: 0 };
    curTop.files++;
    curTop.bytes += sizeBytes;
    topDirStats.set(top, curTop);

    const d2 = parts.length > 2 ? `${parts[0]}/${parts[1]}` : top;
    const curD2 = depth2Stats.get(d2) ?? { files: 0, bytes: 0 };
    curD2.files++;
    curD2.bytes += sizeBytes;
    depth2Stats.set(d2, curD2);
  }

  const excludedDirSet = new Set(opts.excludeDirs);
  let effectiveMode: 'FULL' | 'LAYERED + ZOOM' = excludedDirSet.size > 0 ? 'LAYERED + ZOOM' : 'FULL';

  if (opts.mode === 'auto' && excludedDirSet.size === 0) {
    const totalRepoBytes = allEntries.reduce((acc, e) => acc + e.sizeBytes, 0);
    if (totalRepoBytes > 40 * 1024 * 1024) {
      // Auto-select largest top-level dir for layered mode if huge monorepo
      const largest = [...topDirStats.entries()]
        .filter(([k]) => k !== '(root)')
        .sort((a, b) => b[1].bytes - a[1].bytes)[0];
      if (largest && largest[1].bytes > 30 * 1024 * 1024) {
        excludedDirSet.add(largest[0]);
        effectiveMode = 'LAYERED + ZOOM';
      }
    }
  } else if (opts.mode === 'full') {
    excludedDirSet.clear();
    effectiveMode = 'FULL';
  }

  const includedBlocksByDomain = new Map<string, PackedFileBlock[]>();
  const excludedRecords: Array<{ relPath: string; sizeBytes: number; reason: string }> = [];
  const entrypointContents: Array<{ relPath: string; content: string }> = [];
  const excludedLayeredReadmes: string[] = [];
  const pairedTestFixtures: Array<{ fixture: string; dir: string }> = [];

  for (const entry of allEntries) {
    const fullPath = path.join(opts.repoPath, entry.relPath);
    const exists = fs.existsSync(fullPath) && fs.statSync(fullPath).isFile();

    // Fast pre-check before touching file bytes for layered-dir exclusions
    const topDir = entry.relPath.includes('/') ? entry.relPath.split('/')[0] : '';
    const preClass = classifyFile(entry.relPath, entry.sizeBytes, false, excludedDirSet, opts.zoomDirs);
    if (preClass.action === 'exclude') {
      excludedRecords.push({
        relPath: entry.relPath,
        sizeBytes: entry.sizeBytes,
        reason: preClass.reason,
      });
      if (
        preClass.reason.startsWith('layered-dir:') &&
        /(?:^|\/)README[^/]*$/i.test(entry.relPath)
      ) {
        excludedLayeredReadmes.push(entry.relPath);
      }
      if (preClass.reason === 'fixture/i18n' && entry.relPath.includes('/expected/')) {
        pairedTestFixtures.push({
          fixture: entry.relPath,
          dir: path.posix.dirname(entry.relPath),
        });
      }
      continue;
    }

    if (!exists) {
      excludedRecords.push({
        relPath: entry.relPath,
        sizeBytes: entry.sizeBytes,
        reason: 'missing-in-worktree',
      });
      continue;
    }

    const isBinary = hasNullByteInHead(fullPath);
    const finalClass = classifyFile(
      entry.relPath,
      entry.sizeBytes,
      isBinary,
      excludedDirSet,
      opts.zoomDirs
    );
    if (finalClass.action === 'exclude') {
      excludedRecords.push({
        relPath: entry.relPath,
        sizeBytes: entry.sizeBytes,
        reason: finalClass.reason,
      });
      continue;
    }

    const content = fs.readFileSync(fullPath, 'utf-8');
    const domain = assignDomain(entry.relPath, opts.zoomDirs);
    const fmt = formatFileBlock(entry.relPath, content);
    const list = includedBlocksByDomain.get(domain) ?? [];
    list.push({
      relPath: entry.relPath,
      domain,
      lines: fmt.lines,
      rawBytes: entry.sizeBytes,
      formatted: fmt.formatted,
      formattedBytes: fmt.formattedBytes,
    });
    includedBlocksByDomain.set(domain, list);

    if (
      entry.relPath.startsWith('.github/workflows/') ||
      entry.relPath.startsWith('ci/') ||
      entry.relPath.startsWith('concourse/') ||
      /(?:^|\/)(?:GNUmakefile|Makefile|Dockerfile[^/]*|docker-compose[^/]*|package\.json|pyproject\.toml)$/.test(
        entry.relPath
      )
    ) {
      entrypointContents.push({ relPath: entry.relPath, content });
    }
    void topDir;
  }

  // Order domains deterministically with ROOT_CI_CONFIG first, ZOOM_* last
  const domainNames = [...includedBlocksByDomain.keys()].sort((a, b) => {
    if (a === 'ROOT_CI_CONFIG') return -1;
    if (b === 'ROOT_CI_CONFIG') return 1;
    if (a.startsWith('ZOOM_') && !b.startsWith('ZOOM_')) return 1;
    if (!a.startsWith('ZOOM_') && b.startsWith('ZOOM_')) return -1;
    return a.localeCompare(b);
  });

  const maxShardBytes = Math.round(opts.maxShardMb * 1024 * 1024);
  const allShards: DomainShard[] = [];
  let shardCounter = 1;
  for (const domain of domainNames) {
    const blocks = includedBlocksByDomain.get(domain) ?? [];
    const shards = packDomainIntoShards(shardCounter, domain, blocks, maxShardBytes);
    allShards.push(...shards);
    shardCounter += shards.length;
  }

  // Cross-domain link map
  const crossLinks = extractCrossDomainLinks(entrypointContents, knownPaths);

  // Reference check for non-layered notable excluded assets (binaries, lockfiles, oversized)
  const notableExcluded = excludedRecords
    .filter(
      (r) =>
        r.reason === 'lockfile' ||
        r.reason.startsWith('oversized>') ||
        (r.reason === 'binary/asset' && !r.relPath.startsWith('src/'))
    )
    .slice(0, 40);

  const excludedRefs: Array<{ relPath: string; sizeBytes: number; reason: string; refs: string[] }> = [];
  for (const item of notableExcluded) {
    const base = path.posix.basename(item.relPath);
    let refs: string[] = [];
    try {
      const out = runGit(opts.repoPath, ['grep', '-l', '-F', base, '--', ':!*.po', ':!*.out']);
      refs = out
        .split('\n')
        .map((s) => s.trim())
        .filter((s) => s && s !== item.relPath)
        .slice(0, 5);
    } catch {
      // git grep exits 1 when no matches
    }
    excludedRefs.push({ ...item, refs });
  }

  // Churn (last 50 commits)
  let churnLines: Array<{ dir: string; touches: number }> = [];
  try {
    const logOut = runGit(opts.repoPath, ['log', '-n', '50', '--name-only', '--pretty=format:']);
    const churnMap = new Map<string, number>();
    for (const raw of logOut.split('\n')) {
      const p = raw.trim();
      if (!p) continue;
      const parts = p.split('/');
      const key = parts.length > 1 ? `${parts[0]}/${parts[1]}` : '(root)';
      churnMap.set(key, (churnMap.get(key) ?? 0) + 1);
    }
    churnLines = [...churnMap.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15)
      .map(([dir, touches]) => ({ dir, touches }));
  } catch {
    churnLines = [];
  }

  // Active Maintainers / Ownership Map (last 50 commits)
  let activeMaintainers: ActiveMaintainer[] = [];
  try {
    const authorLog = runGit(opts.repoPath, ['log', '-n', '50', '--format=AUTHOR:%an', '--name-only']);
    activeMaintainers = parseActiveMaintainers(authorLog, 12, 3);
  } catch {
    activeMaintainers = [];
  }

  // Live GitHub pulse (optional)
  const pulse = opts.github ? await fetchGitHubPulse(opts.github) : null;

  // Compute summary stats
  const totalIncludedFiles = allShards.reduce((acc, s) => acc + s.files.length, 0);
  const totalIncludedRawBytes = allShards.reduce(
    (acc, s) => acc + s.files.reduce((a, f) => a + f.rawBytes, 0),
    0
  );
  const totalShardBytes = allShards.reduce((acc, s) => acc + s.totalBytes, 0);
  const excludedByReason = new Map<string, { files: number; bytes: number }>();
  for (const r of excludedRecords) {
    const cur = excludedByReason.get(r.reason) ?? { files: 0, bytes: 0 };
    cur.files++;
    cur.bytes += r.sizeBytes;
    excludedByReason.set(r.reason, cur);
  }

  // Build 00_DR_MASTER_MAP.md
  const mapSections: string[] = [];
  mapSections.push(
    `# 00_DR_MASTER_MAP — ${opts.github ?? opts.slug} (\`${branch}\`)`,
    '',
    `> Опорный навигатор (README) для Gemini Deep Research (режим \`Hybrid: Drive > Web\` или \`Pure Code / Search = OFF\`).`,
    `> Сначала прочитай этот файл целиком, затем переходи к нужным доменным шардам \`01_*.md .. ${String(allShards.length).padStart(2, '0')}_*.md\`.`,
    '',
    '## 1. Паспорт снимка',
    `- **Репозиторий:** ${opts.github ? `https://github.com/${opts.github}` : opts.repoPath}`,
    `- **Ветка:** \`${branch}\``,
    `- **HEAD SHA:** \`${headSha}\` (${headDate}) — *${headSubject}*`,
    `- **Режим упаковки:** \`${effectiveMode}\` (лимит шарда: ${opts.maxShardMb} MB)`,
    `- **Включено в шарды (100% дословно, с номерами строк):** ${totalIncludedFiles} файлов (${formatMb(totalIncludedRawBytes)} исходников → ${formatMb(totalShardBytes)} в ${allShards.length} шардах)`,
    `- **Исключено из шардов (зафиксировано в секции 5):** ${excludedRecords.length} файлов`,
    excludedDirSet.size > 0
      ? `- **Вынесенные тяжёлые директории (доступны через \`--zoom\`):** ${[...excludedDirSet].map((d) => `\`${d}/\``).join(', ')}`
      : `- **Вынесенные тяжёлые директории:** нет (упакован весь репозиторий)`,
    ''
  );

  mapSections.push(
    '## 2. Дерево репозитория (верхний уровень и подкаталоги глубины 2)',
    '',
    '| Директория | Файлов | Полный вес | Статус в пакете |',
    '| :--- | ---: | ---: | :--- |'
  );
  const sortedTop = [...topDirStats.entries()].sort((a, b) => b[1].bytes - a[1].bytes);
  for (const [dir, st] of sortedTop) {
    const status = excludedDirSet.has(dir)
      ? 'Вынесено (карта ниже + доступно через `--zoom`)'
      : 'Включено в шарды (100% чистого кода)';
    mapSections.push(`| \`${dir}\` | ${st.files} | ${formatMb(st.bytes)} | ${status} |`);
  }
  mapSections.push('');

  if (excludedDirSet.size > 0) {
    mapSections.push('### Подкаталоги вынесенных директорий (для запроса Zoom-шардов)', '');
    const excludedSubdirs = [...depth2Stats.entries()]
      .filter(([d2]) => excludedDirSet.has(d2.split('/')[0]))
      .sort((a, b) => b[1].bytes - a[1].bytes)
      .slice(0, 25);
    mapSections.push('| Подкаталог | Файлов | Вес |', '| :--- | ---: | ---: |');
    for (const [d2, st] of excludedSubdirs) {
      mapSections.push(`| \`${d2}/\` | ${st.files} | ${formatMb(st.bytes)} |`);
    }
    mapSections.push('');
  }

  mapSections.push(
    '## 3. Оглавление доменных шардов',
    '',
    '| Файл шарда | Домен | Файлов | Размер шарда | Примеры путей внутри |',
    '| :--- | :--- | ---: | ---: | :--- |'
  );
  for (const shard of allShards) {
    const sample = shard.files
      .slice(0, 3)
      .map((f) => `\`${f.relPath}\``)
      .join(', ');
    mapSections.push(
      `| \`${shard.filename}\` | \`${shard.domain}\` | ${shard.files.length} | ${formatMb(shard.totalBytes)} | ${sample} |`
    );
  }
  mapSections.push('');

  mapSections.push(
    '## 4. Граф междоменных связей (`Cross-Domain Dependency Map`)',
    '',
    '> Автоматически извлечено из CI workflows, `Dockerfile*`, `docker-compose*`, `Makefile` и конфигов сборки.',
    ''
  );
  if (crossLinks.length === 0) {
    mapSections.push('*(Прямые междоменные ссылки в CI/сборке не обнаружены.)*', '');
  } else {
    mapSections.push('| Точка входа (CI / Сборка) | Вызываемые файлы и каталоги |', '| :--- | :--- |');
    for (const link of crossLinks.slice(0, 50)) {
      mapSections.push(
        `| \`${link.sourceFile}\` | ${link.targets.map((t) => `\`${t}\``).join(', ')} |`
      );
    }
    mapSections.push('');
  }

  mapSections.push(
    '## 5. Карта исключённых файлов и их связей (`Excluded Assets & Reference Map`)',
    '',
    '| Категория исключения | Файлов | Суммарный вес |',
    '| :--- | ---: | ---: |'
  );
  for (const [reason, st] of [...excludedByReason.entries()].sort((a, b) => b[1].bytes - a[1].bytes)) {
    mapSections.push(`| \`${reason}\` | ${st.files} | ${formatMb(st.bytes)} |`);
  }
  mapSections.push('');

  if (excludedRefs.length > 0) {
    mapSections.push(
      '### Ключевые исключённые ассеты/бинарники/крупные файлы и точки их упоминания в коде',
      '',
      '| Исключённый файл | Причина | Размер | Где упоминается (`git grep`) |',
      '| :--- | :--- | ---: | :--- |'
    );
    for (const er of excludedRefs) {
      const refText =
        er.refs.length > 0 ? er.refs.map((r) => `\`${r}\``).join(', ') : '*(прямых упоминаний нет)*';
      mapSections.push(
        `| \`${er.relPath}\` | \`${er.reason}\` | ${(er.sizeBytes / 1024).toFixed(1)} KB | ${refText} |`
      );
    }
    mapSections.push('');
  }

  if (pairedTestFixtures.length > 0) {
    const byDir = new Map<string, number>();
    for (const pf of pairedTestFixtures) {
      byDir.set(pf.dir, (byDir.get(pf.dir) ?? 0) + 1);
    }
    mapSections.push(
      '### Связь исключённых эталонов тестов (`expected/*.out`) со сценариями',
      '',
      `Исключено ${pairedTestFixtures.length} эталонных файлов вывода в каталогах \`expected/\` (сами тестовые сценарии \`.sql\`/\`.py\` оставлены в соответствующих каталогах):`,
      ...([...byDir.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 12)
        .map(([d, cnt]) => `- \`${d}/\` (${cnt} файлов) ↔ соседний каталог \`sql/\``)),
      ''
    );
  }

  if (excludedLayeredReadmes.length > 0) {
    mapSections.push(
      '### Внутренние `README*` внутри вынесенных директорий (индекс документации ядра)',
      '',
      ...excludedLayeredReadmes.slice(0, 40).map((r) => `- \`${r}\``),
      excludedLayeredReadmes.length > 40
        ? `- *...и ещё ${excludedLayeredReadmes.length - 40} README-файлов*`
        : '',
      ''
    );
  }

  mapSections.push(
    '## 6. Живой пульс репозитория и GitHub (для работы при `Google Search = OFF`)',
    '',
    '### Горячий churn (последние 50 коммитов — осторожно с прямыми PR без Issue)',
    '| Директория | Изменений файлов в 50 коммитах |',
    '| :--- | ---: |',
    ...churnLines.map((c) => `| \`${c.dir}\` | ${c.touches} |`),
    ''
  );

  if (activeMaintainers.length > 0) {
    mapSections.push(
      '### Активные мейнтейнеры по областям (последние 50 коммитов — Active Maintainers Map)',
      '> Показывает, кто реально отвечает за какие каталоги и кого стоит учитывать при обсуждении/ревью (никогда не пинговать без причины).',
      '',
      '| Автор | Коммитов (из 50) | Ключевые директории |',
      '| :--- | ---: | :--- |',
      ...activeMaintainers.map(
        (m) =>
          `| ${m.author} | ${m.commits} | ${m.topDirs.length > 0 ? m.topDirs.map((d) => `\`${d}\``).join(', ') : '—'} |`
      ),
      ''
    );
  }

  if (pulse) {
    if (pulse.closedStats) {
      mapSections.push(
        '### Культура ревью (последние 100 закрытых PR)',
        `- Смёржено: **${pulse.closedStats.merged}/${pulse.closedStats.total}**, закрыто без мёржа: **${pulse.closedStats.unmerged}**`,
        `- Внешние авторы (не MEMBER/COLLABORATOR): **${pulse.closedStats.extMerged}** смёржено, **${pulse.closedStats.extUnmerged}** закрыто без мёржа`,
        ''
      );
    }
    mapSections.push(`### Открытые Issues (${pulse.openIssues.length})`, '');
    for (const iss of pulse.openIssues.slice(0, 30)) {
      const lbl = iss.labels.length > 0 ? ` [${iss.labels.join(', ')}]` : '';
      mapSections.push(`- **#${iss.number}** (${iss.createdAt}, ${iss.comments} комм.)${lbl}: ${iss.title}`);
    }
    mapSections.push('', `### Открытые Pull Requests (${pulse.openPrs.length} — не дублировать!)`, '');
    for (const pr of pulse.openPrs.slice(0, 40)) {
      mapSections.push(`- **PR #${pr.number}** (\`${pr.base}\`, ${pr.author} [${pr.association}]): ${pr.title}`);
    }
    if (pulse.error) {
      mapSections.push('', `> Примечание GitHub API: ${pulse.error}`);
    }
    mapSections.push('');
  }

  // Write output directory cleanly
  fs.rmSync(opts.outDir, { recursive: true, force: true });
  fs.mkdirSync(opts.outDir, { recursive: true });

  const masterMapContent = mapSections.join('\n');
  fs.writeFileSync(path.join(opts.outDir, '00_DR_MASTER_MAP.md'), masterMapContent, 'utf-8');

  for (const shard of allShards) {
    fs.writeFileSync(path.join(opts.outDir, shard.filename), shard.content, 'utf-8');
  }

  // Write tailored ready-to-paste DR start prompt inside the pack
  const startPrompt = [
    `# Готовый стартовый промпт для Gemini Deep Research (\`Hybrid: Drive > Web\` · Доменные миссии \`<= 4–5 MB\`)`,
    '',
    `> **Защита от зависаний DR:** загрузи всю папку \`DR_${opts.slug}/\` в Google Drive, но **в одну сессию Deep Research выбирай \`00_DR_MASTER_MAP.md\` + 1–3 шарда одного домена (суммарно \`<= 4–5 MB\`)** — тогда прогон гарантированно завершится за 10–25 минут. Включи \`Google Search = ON\` (протокол \`Hybrid: Drive > Web\`) и вставь промпт ниже:`,
    '',
    '```text',
    `Ты проводишь инженерный и архитектурный аудит выбранного домена кодовой базы ${opts.github ?? opts.slug} (ветка ${branch}, HEAD ${headSha}) на основе приложенных файлов из папки DR_${opts.slug}.`,
    '',
    'FRESH DELTA ПОСЛЕ СБОРКИ ПАКЕТА (заполни вручную 1–3 строками перед запуском, если были свежие мёржи):',
    '- Смёржены после снапшота: <указать или "нет">',
    '- Наши уже поданные (СТОП-ЛИСТ): <указать Issue/PR или "нет">',
    '',
    'ПРАВИЛА ТОЧНОСТИ И ПРОТОКОЛ HYBRID (DRIVE > WEB) [v1.4]:',
    '1. ИЕРАРХИЯ ИСТИНЫ: для кода, конфигов, CI, версий, file:line, открытых PR и Issues ЕДИНСТВЕННЫЙ источник истины — приложенные файлы из Google Drive (DR_' + opts.slug + '/). Веб-поиск НИКОГДА не может опровергать или подменять код из Drive.',
    '2. ПОРЯДОК ЧТЕНИЯ: сначала ПОЛНОСТЬЮ прочитай `00_DR_MASTER_MAP.md` (дерево, шарды, граф связей, исключённые файлы, churn, Active Maintainers Map, открытые PR и Issues), затем детально изучи ТОЛЬКО приложенные в эту сессию доменные шарды (не пытайся додумывать содержимое невыбранных шардов).',
    '3. РАЗДЕЛЕНИЕ PR И ISSUES: открытые Pull Requests из секции 6 — строгий СТОП-ЛИСТ (не дублировать!). Открытые Issues БЕЗ привязанного PR — наоборот ПРИОРИТЕТНЫЕ ЦЕЛИ для вклада.',
    '4. БЕЛЫЙ СПИСОК GOOGLE SEARCH (только если Search = ON, на финальном этапе, <= 25% шагов): разрешено искать ТОЛЬКО то, чего нет в Drive — (a) внешняя экосистема и каналы комьюнити (сайт, docs.*, CLA, смежные репо), (b) Prior Art в upstream/аналогах по конкретным найденным проблемам, (c) release notes, спецификации рантайма/ЯП и breaking changes зависимостей/ОС/CI, (d) проверка внешних ссылок из кода, (e) публичные сигналы roadmap/доклады мейнтейнеров, (f) известные баги окружения и EOL-статус зависимостей. ЗАПРЕЩЕНО искать в вебе исходники целевого репо, общие обзоры/споры или переносить поведение других веток/форков без подтверждения из Drive.',
    '5. МАРКИРОВКА И ЯКОРЯ: каждый факт и дефект помечай `[DRIVE: path/to/file:line | "<цитата-якорь 5-8 слов>"]` или `[WEB: источник/URL]` (цитата страхует от сдвига номеров строк).',
    '6. СПЕЦИФИКАЦИЯ РАНТАЙМА + V3-РЕПРОДЬЮСЕР: для любого неочевидного поведения Bash/Python/Make/Docker/SQL сверь официальную документацию целевой версии и дай 1-строчную команду для 5-секундной локальной проверки.',
    '7. МЕЖШАРДОВЫЙ ПРЕДОХРАНИТЕЛЬ: если вывод опирается на «X нигде не используется / не устанавливается / не вызывается», а другие шарды не подключены — ставь метку `[NEEDS GLOBAL GREP]` с готовой командой `git grep` и не ранжируй выше локально доказанных багов.',
    '8. SECURITY DISCLOSURE GATE: не оформляй публичных эксплойтов и сценариев атаки — потенциальные уязвимости лишь кратко помечай ссылкой на SECURITY.md.',
    '',
    'СТРУКТУРА ОТЧЁТА (на русском языке, пути и идентификаторы — в оригинале):',
    '1. Архитектурный Overview изученного домена: модули, стек, основные потоки и точки входа.',
    '2. Контур сборки, CI/тестов и ограничения локального запуска на 1 машине в Docker.',
    '3. Карта горячего churn, Active Maintainers Map и стабильных зон в этом домене.',
    '4. Adversarial Self-Check (Kill-List): таблица 3–5 подозрительных мест, которые выглядели как баги на первый взгляд, но были отклонены после проверки Забора Честертона или спецификации рантайма.',
    '5. Топ-5–8 кандидатов для вклада (строго как V0) в двух корзинах: быстрые технические дефекты + цели Инженерного радара (для каждого: [DRIVE: file:line + цитата-якорь], Pain-First, Забор Честертона, Direct PR vs ALIGN FIRST, нужен ли Docker V3, 1-строчный репродьюсер или `git grep`; при наличии Prior Art — краткая пометка [WEB: ...]).',
    `6. Какие 1–2 конкретных шарда или узких \`--zoom\` подкаталога (лимит ${opts.maxShardMb} MB на шард, без OOS upstream/vendor) стоит взять в следующую короткую миссию.`,
    '```',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(opts.outDir, 'DR_START_PROMPT.md'), startPrompt, 'utf-8');

  // Mirror 00_DR_MASTER_MAP and build ready-to-download .zip in workspace/
  const mapPreviewName = `00_DR_MASTER_MAP_${opts.slug}.md`;
  fs.writeFileSync(path.join(opts.workspaceDir, mapPreviewName), masterMapContent, 'utf-8');

  const zipName = `dr-pack-${opts.slug}.zip`;
  const zipPath = path.join(opts.workspaceDir, zipName);
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);

  execFileSync(
    'python3',
    [
      '-c',
      [
        'import os, sys, zipfile',
        'src_dir, dst_zip, root_name = sys.argv[1], sys.argv[2], sys.argv[3]',
        'with zipfile.ZipFile(dst_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:',
        '    for fname in sorted(os.listdir(src_dir)):',
        '        fpath = os.path.join(src_dir, fname)',
        '        if os.path.isfile(fpath):',
        '            zf.write(fpath, arcname=os.path.join(root_name, fname))',
      ].join('\n'),
      opts.outDir,
      zipPath,
      `DR_${opts.slug}`,
    ],
    { stdio: 'inherit' }
  );

  const zipStat = fs.statSync(zipPath);
  console.log(
    JSON.stringify(
      {
        ok: true,
        repo: opts.github ?? opts.repoPath,
        branch,
        headSha,
        mode: effectiveMode,
        includedFiles: totalIncludedFiles,
        excludedFiles: excludedRecords.length,
        shardsCount: allShards.length,
        shards: allShards.map((s) => ({
          filename: s.filename,
          files: s.files.length,
          mb: Number((s.totalBytes / 1048576).toFixed(2)),
        })),
        masterMapPreview: `workspace/${mapPreviewName}`,
        zipArchive: `workspace/${zipName}`,
        zipSizeMb: Number((zipStat.size / 1048576).toFixed(2)),
      },
      null,
      2
    )
  );
}

void main();
