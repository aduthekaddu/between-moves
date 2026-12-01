import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { expect, it } from 'vitest';

it('keeps internal test helpers off the public adapters barrel', () => {
  const entryPoint = createRequire(import.meta.url).resolve('@between-moves/adapters');
  const program = ts.createProgram([entryPoint], {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: [],
  });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(entryPoint);
  const barrel = source && checker.getSymbolAtLocation(source);
  assert.ok(barrel, 'Expected the adapters entry point to resolve to a TypeScript module');

  const exports = new Set(checker.getExportsOfModule(barrel).map((symbol) => symbol.getName()));
  const internal = [
    'MemoryRealtimePublisher',
    'TestInvitationEmailSender',
    'TestInvitationDelivery',
  ];
  const web = [
    'TestMagicLinkEmailSender',
    'TestMagicLinkDelivery',
    'TestNudgeEmailSender',
    'TestNudgeDelivery',
  ];
  expect(internal.filter((name) => exports.has(name))).toEqual([]);
  expect(web.filter((name) => !exports.has(name))).toEqual([]);
});
