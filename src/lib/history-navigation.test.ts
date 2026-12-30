import { expect, it, vi } from 'vitest';
import { bindHistoryNavigation } from './history-navigation';
import { current, goBack, goForward, initialHistory, push } from './nav-history';

function mouse() {
  const target = Object.assign(new EventTarget(), { document: { querySelector: vi.fn() } });
  function click(button: number) {
    return ['mousedown', 'mouseup', 'auxclick'].map((type) => {
      const event = Object.assign(new Event(type, { cancelable: true }), { button });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    });
  }
  return { target: target as unknown as Window, click, modal: target.document.querySelector };
}

it('moves exactly one entry between a game and its article per side click', () => {
  const { target, click } = mouse();
  const game = { view: 'games', gameId: 'demo', article: null } as const;
  const article = { ...game, article: { gameId: 'demo', articleId: 'post' } };
  let history = push(push(initialHistory({ ...game, gameId: null }), game), article);
  const unbind = bindHistoryNavigation(
    target,
    () => {
      history = goBack(history);
    },
    () => {
      history = goForward(history);
    }
  );
  expect(click(3)).toEqual([true, true, true]);
  expect(current(history)).toEqual(game);
  expect(click(4)).toEqual([true, true, true]);
  expect(current(history)).toEqual(article);
  unbind();
  expect(click(3)).toEqual([false, false, false]);
  expect(current(history)).toEqual(article);
});

it('leaves primary, middle and right clicks alone and blocks navigation behind dialogs', () => {
  const { target, click, modal } = mouse();
  const navigate = vi.fn();
  const unbind = bindHistoryNavigation(target, navigate, navigate);
  for (const button of [0, 1, 2]) expect(click(button)).toEqual([false, false, false]);
  modal.mockReturnValue({});
  click(3);
  click(4);
  expect(navigate).not.toHaveBeenCalled();
  unbind();
});

it('uses Alt+arrows without moving tabs or navigating through a modal', () => {
  const { target, modal } = mouse();
  const back = vi.fn(),
    forward = vi.fn();
  const stop = bindHistoryNavigation(target, back, forward);
  function key(key: string, altKey = true, repeat = false) {
    return target.dispatchEvent(
      Object.assign(new Event('keydown', { cancelable: true }), { key, altKey, repeat })
    );
  }
  expect(key('ArrowLeft', false)).toBe(true);
  expect(key('ArrowLeft')).toBe(false);
  key('ArrowLeft', true, true);
  key('ArrowRight');
  modal.mockReturnValue({});
  key('ArrowRight');
  stop();
  expect(key('ArrowLeft')).toBe(true);
  expect(back).toHaveBeenCalledTimes(1);
  expect(forward).toHaveBeenCalledTimes(1);
});
