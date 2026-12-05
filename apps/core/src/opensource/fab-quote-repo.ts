import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { FabQuote, RecordFabQuote } from "@fabdesk/protocol";

/** Stored in the daemon profile, not source control or an export shared with the vendor. */
export class FabQuoteRepo {
  constructor(private readonly db: Database) {}

  list(projectId: string): FabQuote[] {
    return this.db.query<{ quote_json: string }, [string]>(
      "SELECT quote_json FROM fab_quotes WHERE project_id = ? ORDER BY recorded_at DESC, rowid DESC LIMIT 100",
    ).all(projectId).map(row => JSON.parse(row.quote_json) as FabQuote);
  }

  record(projectId: string, input: RecordFabQuote): FabQuote {
    const quote = { ...input, id: randomUUID(), recordedAt: new Date().toISOString() };
    this.db.run("INSERT INTO fab_quotes(id, project_id, recorded_at, quote_json) VALUES (?, ?, ?, ?)",
      [quote.id, projectId, quote.recordedAt, JSON.stringify(quote)]);
    return quote;
  }
}
