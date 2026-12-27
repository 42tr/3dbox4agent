import {useRef} from 'react';

// Each editor owns the current document. Keep only earlier and later snapshots here.
export function useEditHistory<T extends object>(limit: number) {
  const past = useRef<T[]>([]).current;
  const future = useRef<T[]>([]).current;
  return {
    get canUndo() { return past.length > 0 },
    get canRedo() { return future.length > 0 },
    clear() { past.length = future.length = 0 },
    record(current: T) {
      past.push(current);
      if (past.length > limit) past.shift();
      future.length = 0;
    },
    move(current: T, redo: boolean) {
      const next = (redo ? future : past).pop();
      if (next) (redo ? past : future).push(current);
      return next;
    },
  };
}
