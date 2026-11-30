import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parse } from '@typescript-eslint/parser';
import {
  houseWritePaths,
  nonHouseMutationRoutes,
  nonHouseWriteExports,
  workerHouseWriteExports,
} from './house-write-paths.mjs';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mutationExport =
  /export\s+(?:(?:(?:async\s+)?function|const)\s+(?:POST|PUT|PATCH|DELETE)\b|\{[^}]*\b(?:POST|PUT|PATCH|DELETE)\b[^}]*\})/;
const applicationFunctionExport = /export\s+(?:async\s+)?function\s+(\w+)\b/g;

async function filesBelow(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) => {
      const path = resolve(directory, entry.name);
      return entry.isDirectory() ? filesBelow(path) : [path];
    }),
  );
  return nested.flat();
}

function sorted(values) {
  return [...values].sort((left, right) => left.localeCompare(right));
}

test('[BM-017] every House write export and route has a parametric isolation case', async () => {
  const ids = houseWritePaths.map(({ id }) => id);
  const useCases = houseWritePaths.map(({ useCase }) => useCase);
  const routes = houseWritePaths.map(({ route }) => route);
  assert.equal(new Set(ids).size, ids.length, 'House write IDs must be unique');
  assert.equal(new Set(useCases).size, useCases.length, 'House write use cases must be unique');
  assert.equal(new Set(routes).size, routes.length, 'House write routes must be unique');

  const isolationSource = await readFile(
    resolve(repositoryRoot, 'apps/web/src/server/house-write-isolation.integration.test.ts'),
    'utf8',
  );
  const caseArray = isolationSource.match(/const cases:[\s\S]*?=\s*\[([\s\S]*?)\n\];/);
  assert.ok(caseArray?.[1], 'The integration suite must declare a cases array');
  const coveredIds = [...caseArray[1].matchAll(/\bid:\s*'([^']+)'/g)].map((match) => match[1]);
  assert.deepEqual(sorted(coveredIds), sorted(ids));
  assert.equal([...caseArray[1].matchAll(/\boutcome:\s*'[^']+'/g)].length, ids.length);
  assert.equal([...caseArray[1].matchAll(/\brun:\s*/g)].length, ids.length);
  assert.match(isolationSource, /it\.each\(cases\)/);

  const moduleIndexes = await Promise.all(
    ['games', 'houses', 'nights', 'seasons', 'stories'].map((moduleName) =>
      readFile(resolve(repositoryRoot, `packages/application/src/${moduleName}/index.ts`), 'utf8'),
    ),
  );
  const runtimeExports = moduleIndexes
    .flatMap((source) => parse(source, { sourceType: 'module' }).body)
    .filter(
      (statement) =>
        statement.type === 'ExportNamedDeclaration' && statement.exportKind === 'value',
    )
    .flatMap((statement) => statement.specifiers)
    .filter((specifier) => specifier.exportKind === 'value')
    .map(({ local, exported }) => {
      assert.equal(local.name, exported.name, 'Inventory exports must keep their original names');
      return exported.name;
    });
  const expectedExports = sorted([
    ...useCases,
    ...nonHouseWriteExports,
    ...workerHouseWriteExports,
  ]);
  assert.equal(
    new Set(expectedExports).size,
    expectedExports.length,
    'Export classifications must be disjoint',
  );
  assert.deepEqual(sorted(runtimeExports), expectedExports);

  const implementedFunctions = [];
  for (const moduleName of ['games', 'houses', 'nights', 'seasons', 'stories']) {
    const moduleRoot = resolve(repositoryRoot, `packages/application/src/${moduleName}`);
    for (const path of await filesBelow(moduleRoot)) {
      if (!path.endsWith('.ts') || path.endsWith('.test.ts') || path.endsWith('/index.ts'))
        continue;
      const source = await readFile(path, 'utf8');
      implementedFunctions.push(
        ...[...source.matchAll(applicationFunctionExport)].map((match) => match[1]),
      );
    }
  }
  assert.deepEqual(sorted(implementedFunctions), expectedExports);

  const appSources = [];
  for (const app of ['web', 'worker']) {
    for (const path of await filesBelow(resolve(repositoryRoot, `apps/${app}/src`))) {
      if (!/\.[cm]?tsx?$/.test(path) || /\.test\.[cm]?tsx?$/.test(path)) continue;
      appSources.push({
        path: relative(repositoryRoot, path),
        source: await readFile(path, 'utf8'),
      });
    }
  }
  for (const name of workerHouseWriteExports) {
    const reference = new RegExp(`\\b${name}\\b`);
    const paths = appSources.filter(({ source }) => reference.test(source)).map(({ path }) => path);
    assert.deepEqual(
      paths,
      ['apps/worker/src/composition.ts'],
      `${name} must stay in worker composition`,
    );
  }

  const apiRoot = resolve(repositoryRoot, 'apps/web/src/app/api');
  const discoveredMutationRoutes = [];
  for (const path of await filesBelow(apiRoot)) {
    if (!path.endsWith('/route.ts')) continue;
    if (mutationExport.test(await readFile(path, 'utf8'))) {
      discoveredMutationRoutes.push(relative(repositoryRoot, path));
    }
  }
  assert.deepEqual(
    sorted(discoveredMutationRoutes),
    sorted([...routes, ...nonHouseMutationRoutes]),
  );

  for (const { route } of houseWritePaths) {
    const source = await readFile(resolve(repositoryRoot, route), 'utf8');
    assert.match(source, mutationExport, `${route} must remain a mutating route`);
  }
});
