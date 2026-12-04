import { describe, expect, it } from 'vitest';
import { en } from '../i18n/en';
import type { CollabStatus } from './client';
import { rejectionLabel, roomLabel } from './context';

const me = { id: 'p1', name: 'Alice', color: 'blue' as const };
const open = (extra: Partial<CollabStatus> = {}): CollabStatus => ({ state: 'open', me, peers: [], ...extra });

describe('room label', () => {
  it('says why the last change was undone when the room refused it', () => {
    expect(roomLabel(open({ rejected: 'too_large' }), en)).toBe(en.collab.tooLarge);
    expect(roomLabel(open({ rejected: 'invalid' }), en)).toBe(en.collab.rejected);
    expect(rejectionLabel(open({ rejected: 'too_large' }), en)).toBe(en.collab.tooLarge);
  });

  it('shows the usual status otherwise', () => {
    expect(roomLabel(open(), en)).toBe('1 person here');
    expect(rejectionLabel(open(), en)).toBeUndefined();
    // 斷線時說斷線，不說剛才的修改
    expect(roomLabel(open({ state: 'offline', rejected: 'too_large' }), en)).toBe(en.collab.offline);
    expect(rejectionLabel(open({ state: 'offline', rejected: 'too_large' }), en)).toBeUndefined();
    // 只能看的人本來就不能改，照樣顯示「在看」
    const viewer = open({ me: { ...me, viewer: true }, rejected: 'read_only' });
    expect(roomLabel(viewer, en)).toBe(en.collab.viewing(1));
    expect(rejectionLabel(viewer, en)).toBeUndefined();
  });
});
