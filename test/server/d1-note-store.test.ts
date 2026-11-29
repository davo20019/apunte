import { D1NoteStore } from "../../src/server/store/d1-note-store.js";
import { freshDb } from "./helpers.js";
import { runNoteStoreContract } from "./note-store.contract.js";

runNoteStoreContract("D1NoteStore", async () => {
  const db = await freshDb();
  return new D1NoteStore(db);
});
