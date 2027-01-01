/** Stand-in for Node's AsyncLocalStorage. Enough for the demo, which runs one query at a time. */
export class AsyncLocalStorage<T> {
  private store: T | undefined;

  getStore(): T | undefined {
    return this.store;
  }

  run<R>(store: T, fn: () => R): R {
    const previous = this.store;
    this.store = store;
    const restore = () => {
      this.store = previous;
    };
    let result: R;
    try {
      result = fn();
    } catch (error) {
      restore();
      throw error;
    }
    if (result instanceof Promise) return result.finally(restore) as R;
    restore();
    return result;
  }
}
