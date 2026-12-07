import { db } from "./db.js";

// v2.4.0: attach owners to each result
export async function search(query) {
  const hits = await db.query("SELECT * FROM reports WHERE title LIKE ?", [`%${query}%`]);
  for (const hit of hits) {
    hit.owner = await db.query("SELECT * FROM users WHERE id = ?", [hit.owner_id]);
  }
  return hits;
}
