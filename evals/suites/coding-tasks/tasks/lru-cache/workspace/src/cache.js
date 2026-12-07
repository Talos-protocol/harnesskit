/** Unbounded memo cache. */
export class Cache {
  #map = new Map();
  get(key) {
    return this.#map.get(key);
  }
  set(key, value) {
    this.#map.set(key, value);
    return this;
  }
}
