import { describe, expect, it } from 'vitest';
import { dpDependencies } from '../src/lib/model';
import { DEFAULT_EXAMPLE, EXAMPLE_IDS, exampleOf, isExampleId } from './examples';

describe('site examples', () => {
  it('has a step-by-step walkthrough for every example, with a caption on each step', () => {
    for (const id of EXAMPLE_IDS) {
      const { doc, title } = exampleOf(id);
      expect(title.startsWith(`${id}. `)).toBe(true);
      expect(doc.elements.length).toBeGreaterThan(0);
      expect(doc.steps?.length ?? 0).toBeGreaterThanOrEqual(5);
      for (const step of doc.steps ?? []) expect(step.caption.trim()).not.toBe('');
    }
  });

  it('never draws a list node pointing two ways at once', () => {
    // 第 i 個空隙是 'next' 表示 i 指向 i+1，'prev' 表示 i+1 指向 i：節點 i 往外的箭頭是右邊的 'next'、左邊的 'prev'。
    // 反轉串列時忘了拿掉舊的箭頭，就會畫出 1 ← 2 → 3 這種不可能的樣子
    const twoWays: string[] = [];
    for (const id of EXAMPLE_IDS) {
      for (const [n, step] of (exampleOf(id).doc.steps ?? []).entries()) {
        for (const el of step.elements) {
          if (el.type !== 'list' || el.variant !== 'linked' || !el.links) continue;
          const links = el.links;
          el.items.forEach((_, i) => {
            const out = Number(links[i] === 'next') + Number(i > 0 && links[i - 1] === 'prev') + Number(i === el.items.length - 1 && el.cycle !== undefined);
            if (out > 1) twoWays.push(`${id} step ${n + 1}, ${el.id} node ${i}: ${links.join(', ')}`);
          });
        }
      }
    }
    expect(twoWays).toEqual([]);
  });

  it('points DP arrows only at cells computed from others, coming from cells already filled in', () => {
    // 第一列、第一欄是邊界，直接填 0，不是從別格算來：標在那裡會多畫一條箭頭
    const wrong: string[] = [];
    for (const id of EXAMPLE_IDS) {
      for (const [n, step] of (exampleOf(id).doc.steps ?? []).entries()) {
        for (const el of step.elements) {
          if (el.type !== 'dp' || !el.at) continue;
          const { r, c } = el.at;
          const from = dpDependencies(el, el.at);
          if (r === 0 || c === 0 || from.length === 0 || from.some((cell) => !el.cells[cell.r][cell.c])) wrong.push(`${id} step ${n + 1}: (${r}, ${c})`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it('labels every example with a short topic in both languages, a different one each', () => {
    for (const locale of ['en', 'zh-TW'] as const) {
      const topics = EXAMPLE_IDS.map((id) => exampleOf(id).topic[locale]);
      // 標題列放得下：一個題型最多 12 個字
      for (const topic of topics) {
        expect(topic.length).toBeGreaterThan(0);
        expect(topic.length).toBeLessThanOrEqual(12);
      }
      expect(new Set(topics).size).toBe(EXAMPLE_IDS.length);
    }
  });

  it('opens 206 first and only accepts the listed ids from a link', () => {
    expect(DEFAULT_EXAMPLE).toBe('206');
    expect(isExampleId('1143')).toBe(true);
    expect(isExampleId('15')).toBe(false);
    expect(isExampleId(null)).toBe(false);
  });
});
