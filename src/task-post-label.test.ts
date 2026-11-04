import { describe, expect, it } from 'vitest';

import { TASKS_SYSTEM_THREAD_ID } from './db/sessions.js';
import { labelTaskPost, taskPostLabel } from './task-post-label.js';

const task = (series: string) => ({ messaging_group_id: null, thread_id: `${TASKS_SYSTEM_THREAD_ID}:${series}` });

describe('taskPostLabel', () => {
  it('names a task by its series without the random suffix', () => {
    expect(taskPostLabel(task('monitor-pr-292-b105'))).toBe('monitor pr 292');
  });

  it('keeps the id of an unnamed task', () => {
    expect(taskPostLabel(task('t-1a2b3c'))).toBe('task t-1a2b3c');
  });

  it('is null for a chat session', () => {
    expect(taskPostLabel({ messaging_group_id: 'mg-1', thread_id: 'thread-1' })).toBeNull();
    expect(taskPostLabel({ messaging_group_id: 'mg-1', thread_id: null })).toBeNull();
  });
});

describe('labelTaskPost', () => {
  it('prefixes plain text, file captions and edits', () => {
    expect(labelTaskPost({ text: 'hi' }, 'x')).toEqual({ text: '[x] hi' });
    expect(labelTaskPost({ text: '', files: ['a.png'] }, 'x')).toEqual({ text: '[x]', files: ['a.png'] });
    expect(labelTaskPost({ operation: 'edit', messageId: 'm', text: 'hi' }, 'x').text).toBe('[x] hi');
  });

  it('leaves cards, questions, reactions and already-tagged text alone', () => {
    const card = { type: 'card', text: 'c' };
    const reaction = { operation: 'reaction', messageId: 'm', emoji: 'eyes' };
    expect(labelTaskPost(card, 'x')).toBe(card);
    expect(labelTaskPost(reaction, 'x')).toBe(reaction);
    expect(labelTaskPost({ text: '[x] hi' }, 'x')).toEqual({ text: '[x] hi' });
  });
});
