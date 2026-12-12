import { describe, expect, it } from 'vitest';
import { Collection } from '../src/core/collection';
import { MemoryPersistence } from '../src/core/db';
import { NT_BASIC } from '../src/core/notetypes';
import { compensatedEventIds } from '../src/core/replay';
import {
  answerButtons,
  bucketTotal,
  heatmap,
  hourly,
  reviewTotals,
  reviewsPerDay,
  todayStats,
  trueRetention,
} from '../src/core/stats';
import { CardState, type Revlog } from '../src/core/types';

// Thursday 2026-10-29, noon local.
const T0 = new Date(2026, 9, 29, 12, 0, 0).getTime();

async function make() {
  const persistence = new MemoryPersistence();
  const col = new Collection(persistence);
  col.clock = () => T0;
  await col.load();
  const deck = col.getOrCreateDeck('Lang');
  const note = col.addNote(NT_BASIC, ['q0', 'a0'], [], deck.id);
  const card = [...col.cards.values()].find((c) => c.noteId === note.id)!;
  return { persistence, col, deck, card };
}

async function reload(persistence: MemoryPersistence) {
  const col = new Collection(persistence);
  col.clock = () => T0;
  await col.load();
  return col;
}

/** Every log-based Stats count for today, computed as Stats.tsx does. */
function statsCounts(col: Collection) {
  const log = [...col.revlog.values()];
  const roll = col.settings.rolloverHour;
  const compensated = compensatedEventIds([...col.events.values()]);
  const today = todayStats(log, col.today, roll, compensated);
  const days = reviewsPerDay(log, col.today, roll, 7, compensated);
  const heat = heatmap(log, col.today, roll, 365, compensated);
  const hours = hourly(log, col.today, roll, 7, compensated);
  const buttons = answerButtons(log, col.today, roll, 7, compensated);
  const retention = trueRetention(log, col.today, roll, compensated);
  const startOfToday = col.dayStart(col.today);
  const studiedToday = log.filter(
    (r) => r.id >= startOfToday && r.ease > 0 && !compensated.has(r.eventId),
  ).length;
  return {
    todayAnswers: today.answers,
    todayLearn: today.learn,
    todayCards: today.cards,
    chartToday: bucketTotal(days[days.length - 1]),
    totals: reviewTotals(days).total,
    heatToday: heat.cells[heat.cells.length - 1].count,
    heatTotal: heat.total,
    hourly: hours.reduce((n, h) => n + h.count, 0),
    buttons: Object.values(buttons.counts).flat().reduce((n, c) => n + c, 0),
    retention: retention.reduce((n, r) => n + r.youngPass + r.youngFail + r.maturePass + r.matureFail, 0),
    studiedToday,
  };
}

describe('revlog dedup by eventId (#150)', () => {
  it('a pulled echo of an own review event does not duplicate its revlog row', async () => {
    const { col, card } = await make();
    await col.answer(card.id, 3, 4000);
    const event = [...col.events.values()].find((e) => e.kind === 'review')!;
    expect(col.revlog.size).toBe(1);

    // The pull lookback re-delivers the event this device just pushed.
    await col.applyReviewEvents([event]);
    await col.applyReviewEvents([event]);
    expect(col.revlog.size).toBe(1);
    expect([...col.revlog.values()].filter((r) => r.eventId === event.eventId)).toHaveLength(1);
  });

  it('load heals a duplicate row sharing an eventId under a different numeric id', async () => {
    const { persistence, col, card } = await make();
    await col.answer(card.id, 3, 4000);
    await col.flush();
    const row = [...col.revlog.values()][0];

    // A second writer sharing the database materialised the same event
    // under a fresh numeric id (the live #150 duplicate, +42s).
    const duplicate: Revlog = { ...row, id: row.id + 42_000 };
    persistence.data.get('revlog')!.set(duplicate.id, structuredClone(duplicate));

    const healed = await reload(persistence);
    expect(healed.revlog.size).toBe(1);
    expect([...healed.revlog.values()][0].id).toBe(row.id);
    expect(statsCounts(healed).todayAnswers).toBe(1);

    // The heal is persisted: the extra row is deleted from storage.
    await healed.flush();
    expect(persistence.data.get('revlog')!.size).toBe(1);
    const again = await reload(persistence);
    expect(again.revlog.size).toBe(1);
  });

  it('bulk import does not add a second row for an eventId already present', async () => {
    const { col, card } = await make();
    await col.answer(card.id, 3, 4000);
    const row = [...col.revlog.values()][0];

    col.bulk('Merge backup', (api) => {
      api.putRevlog({ ...row, id: row.id + 42_000 });
    });
    expect(col.revlog.size).toBe(1);
    expect([...col.revlog.values()][0].id).toBe(row.id);
  });

  it('an undone filtered-deck review counts nowhere after reload', async () => {
    const { persistence, col, card } = await make();
    const baseline = statsCounts(col);
    expect(baseline.todayAnswers).toBe(0);

    const cram = col.createFiltered('Cram', { search: 'q0', limit: 10, order: 'added', reschedule: true });
    const claimed = col.cards.get(card.id)!;
    expect(claimed.deckId).toBe(cram.id);
    await col.answer(claimed.id, 3, 5000);
    expect(statsCounts(col).todayAnswers).toBe(1);

    col.undo();
    await col.flush();
    const reloaded = await reload(persistence);
    expect(statsCounts(reloaded)).toEqual(baseline);
    // Time was genuinely spent and stays, by the #105 decision.
    const log = [...reloaded.revlog.values()];
    const compensated = compensatedEventIds([...reloaded.events.values()]);
    expect(todayStats(log, reloaded.today, reloaded.settings.rolloverHour, compensated).timeMs).toBe(5000);
  });

  it('preview-deck undo removes the revlog row and leaves no countable row after reload', async () => {
    const { persistence, col, card } = await make();
    const preview = col.createFiltered('Preview', { search: 'q0', limit: 10, order: 'added', reschedule: false });
    const claimed = col.cards.get(card.id)!;
    expect(claimed.deckId).toBe(preview.id);

    await col.answer(claimed.id, 3, 3000);
    expect(col.revlog.size).toBe(1);
    col.undo();
    expect(col.revlog.size).toBe(0);

    await col.flush();
    const reloaded = await reload(persistence);
    expect(reloaded.revlog.size).toBe(0);
    expect(statsCounts(reloaded).todayAnswers).toBe(0);
    expect(reloaded.cards.get(card.id)?.state).toBe(CardState.New);
  });
});

describe('undo stack survives sync-pull echoes (#154)', () => {
  it('a settings echo pull does not clear the undo stack', async () => {
    const { col, card } = await make();
    await col.answer(card.id, 3, 4000);
    expect(col.undoLabel).toBe('Answer');

    // The pull lookback re-delivers the settings doc this device pushed.
    const applied = col.applyRemote([
      { store: 'settings', id: 'settings', changedAt: T0 + 60_000, data: { ...col.settings } },
    ]);
    expect(applied).toBe(0);
    expect(col.undoLabel).toBe('Answer');

    col.undo();
    expect(col.cards.get(card.id)?.state).toBe(CardState.New);
  });

  it('a genuine remote settings change applies without clearing the undo stack', async () => {
    const { col, card } = await make();
    await col.answer(card.id, 3, 4000);
    expect(col.undoLabel).toBe('Answer');

    const applied = col.applyRemote([
      {
        store: 'settings',
        id: 'settings',
        changedAt: T0 + 60_000,
        data: { ...col.settings, learnAheadMins: 45 },
      },
    ]);
    expect(applied).toBe(1);
    expect(col.settings.learnAheadMins).toBe(45);
    expect(col.undoLabel).toBe('Answer');
  });

  it('an entity echo does not clear the stack, a genuine remote entity change does', async () => {
    const { col, deck, card } = await make();
    await col.answer(card.id, 3, 4000);
    expect(col.undoLabel).toBe('Answer');

    const echo = col.applyRemote([
      { store: 'decks', id: String(deck.id), changedAt: T0 + 60_000, data: structuredClone(col.decks.get(deck.id)) },
    ]);
    expect(echo).toBe(0);
    expect(col.undoLabel).toBe('Answer');

    const changed = col.applyRemote([
      {
        store: 'decks',
        id: String(deck.id),
        changedAt: T0 + 120_000,
        data: { ...structuredClone(col.decks.get(deck.id)), name: 'Renamed remotely' },
      },
    ]);
    expect(changed).toBe(1);
    expect(col.decks.get(deck.id)?.name).toBe('Renamed remotely');
    expect(col.undoLabel).toBeUndefined();
  });
});
