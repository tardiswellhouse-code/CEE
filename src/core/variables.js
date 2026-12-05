// sys.var store (SET_VAR / sys.var.<name>). A Map, so names like `__proto__` are just names.
// Reading a variable that has not been set yet returns 0 (decisions.md 2026-11-14).

export class Variables {
  #values = new Map();

  get(name) {
    return this.#values.has(name) ? this.#values.get(name) : 0;
  }

  set(name, value) {
    this.#values.set(name, value);
  }

  snapshot() {
    return Object.fromEntries(this.#values);
  }
}
