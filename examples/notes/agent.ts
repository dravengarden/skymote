import { defineAgent, fn, functions, type Call } from "skymote";

const db = async ({ env }: Call) => {
  await env["DB"].prepare("CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, day TEXT NOT NULL, text TEXT NOT NULL)").run();
  return env["DB"];
};

const notes = functions("notes", "The user's notes, kept over all conversations.", {
  add: fn<{ text: string }>({
    description: "Keep a note. Returns its id.",
    input: { type: "object", properties: { text: { type: "string", maxLength: 2000 } }, required: ["text"] },
    output: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    replay: "safe", // because the id of the call is the key: a second time nothing is added
    run: async ({ text }, call) => {
      await (await db(call)).prepare("INSERT OR IGNORE INTO notes (id, day, text) VALUES (?, date('now'), ?)").bind(call.id, text).run();
      return { id: call.id };
    },
  }),
  find: fn<{ text?: string }>({
    description: "The newest 50 notes, or those that contain a text.",
    input: { type: "object", properties: { text: { type: "string" } } },
    output: { type: "array", items: { type: "object", properties: { id: { type: "string" }, day: { type: "string" }, text: { type: "string" } }, required: ["id", "day", "text"] } },
    replay: "safe",
    run: async ({ text = "" }, call) => (await (await db(call)).prepare("SELECT id, day, text FROM notes WHERE instr(lower(text), lower(?)) > 0 ORDER BY day DESC, rowid DESC LIMIT 50").bind(text).all()).results,
  }),
  remove: fn<{ id: string }>({
    description: "Delete a note.",
    input: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    output: { type: "object", properties: { removed: { type: "boolean" } }, required: ["removed"] },
    run: async ({ id }, call) => ({ removed: (await (await db(call)).prepare("DELETE FROM notes WHERE id = ?").bind(id).run()).meta.changes > 0 }),
  }),
});

export default defineAgent({ prompt: "You keep the user's notes.", parts: [notes] });
