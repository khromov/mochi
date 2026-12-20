import { describe, expect, test } from 'bun:test';
import { canonicalCwdTarget, rebasePath } from './canonicalCwd';

describe('canonicalCwdTarget', () => {
  test('moves a cwd typed in another case, from a subst drive, or through a junction', () => {
    expect(canonicalCwdTarget('c:\\github\\app', 'C:\\GitHub\\app')).toBe('C:\\GitHub\\app');
    expect(canonicalCwdTarget('S:\\', 'C:\\work\\app')).toBe('C:\\work\\app');
    expect(canonicalCwdTarget('C:\\link\\app', 'D:\\real\\app')).toBe('D:\\real\\app');
  });

  test('stays when the cwd is already real, or a mapped drive resolves to its UNC share', () => {
    expect(canonicalCwdTarget('C:\\GitHub\\app', 'C:\\GitHub\\app')).toBeNull();
    expect(canonicalCwdTarget('Z:\\app', '\\\\server\\share\\app')).toBeNull();
    expect(canonicalCwdTarget('Z:\\app', '\\\\?\\UNC\\server\\share\\app')).toBeNull();
    expect(canonicalCwdTarget('\\\\server\\share\\APP', '\\\\server\\share\\app')).toBe('\\\\server\\share\\app');
  });
});

describe('rebasePath', () => {
  test('moves a path under the typed cwd, compared without case, onto the real one', () => {
    expect(rebasePath('c:\\github\\app\\src\\Page.svelte', 'c:\\github\\app', 'C:\\GitHub\\app')).toBe('C:\\GitHub\\app\\src\\Page.svelte');
    expect(rebasePath('C:\\github\\APP\\src\\Page.svelte', 'c:\\github\\app', 'C:\\GitHub\\app')).toBe('C:\\GitHub\\app\\src\\Page.svelte');
    expect(rebasePath('c:\\github\\app', 'c:\\github\\app', 'C:\\GitHub\\app')).toBe('C:\\GitHub\\app');
    expect(rebasePath('S:\\src\\Page.svelte', 'S:\\', 'C:\\work\\app')).toBe('C:\\work\\app\\src\\Page.svelte');
  });

  test('leaves a path outside the typed cwd alone', () => {
    expect(rebasePath('c:\\github\\app2\\src\\Page.svelte', 'c:\\github\\app', 'C:\\GitHub\\app')).toBeNull();
    expect(rebasePath('D:\\data\\app.db', 'S:\\', 'C:\\work\\app')).toBeNull();
  });
});
