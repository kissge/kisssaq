import "../worker-configuration.d.ts";

import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

const databaseSchema = z.object({
  /** [question, answer, folderID, genreID, comment, flag] */
  q: z.array(
    z.tuple([
      z.string(),
      z.string(),
      z.number().nullable().optional(),
      z.number().nullable().optional(),
      z.string().nullable().optional(),
      z.number().nullable().optional(),
    ]),
  ),
  /** folder names */
  f: z.array(z.string()),
  /** genre names */
  g: z.array(z.string()),
});

type Database = z.infer<typeof databaseSchema>;

function objectKey(userID: string): string {
  return `questions/${userID}.json`;
}

function parseDatabase(json: string): Database {
  let rawDatabase: unknown;
  try {
    rawDatabase = JSON.parse(json);
  } catch {
    throw new HTTPException(500, { message: "Corrupted data" });
  }

  const database = databaseSchema.safeParse(rawDatabase);
  if (!database.success) {
    throw new HTTPException(500, { message: "Corrupted data" });
  }
  return database.data;
}

function getJSTNow(): string {
  return new Date().toLocaleString("sv-SE", {
    timeZone: "Asia/Tokyo",
    hour12: false,
  });
}

const app = new Hono<{ Bindings: CloudflareBindings }>()
  .use(
    "*",
    cors({
      origin: (origin, c) => {
        const allowedOrigins = (c.env.ALLOWED_ORIGINS ?? "http://localhost:5173").split(",");

        return allowedOrigins.includes(origin) ? origin : null;
      },
    }),
  )
  .get("/question/:id", async (c) => {
    const id = c.req.param("id");

    const object = await c.env.Bucket.get(objectKey(id));
    if (object) {
      const updatedAt = object.customMetadata?.updatedAt;
      if (!updatedAt) {
        throw new HTTPException(500, { message: "Corrupted data" });
      }
      return c.json({
        db: parseDatabase(await object.text()),
        /** yyyy-MM-dd hh:mm:ss */
        updatedAt,
      });
    }

    // Fallback for data saved before the move to R2 (stored in D1).
    const row = await c.env.Database.prepare(
      "SELECT db_json, updated_at FROM questions WHERE user_id = ?",
    )
      .bind(id)
      .first<{ db_json: string; updated_at: string }>();

    if (!row) {
      throw new HTTPException(404, { message: "Not found" });
    }

    const db = parseDatabase(row.db_json);

    // Copy the legacy data to R2 so that later reads are served from R2.
    c.executionCtx.waitUntil(
      c.env.Bucket.put(objectKey(id), JSON.stringify(db), {
        httpMetadata: { contentType: "application/json" },
        customMetadata: { updatedAt: row.updated_at },
        // Do not overwrite data that was saved in the meantime.
        onlyIf: { etagDoesNotMatch: "*" },
      }),
    );

    return c.json({
      db,
      /** yyyy-MM-dd hh:mm:ss */
      updatedAt: row.updated_at,
    });
  })
  .put(
    "/question/:id",
    zValidator(
      "json",
      z.object({
        db: databaseSchema,
      }),
    ),
    async (c) => {
      const id = c.req.param("id");
      const body = c.req.valid("json");

      const updatedAt = getJSTNow();
      await c.env.Bucket.put(objectKey(id), JSON.stringify(body.db), {
        httpMetadata: { contentType: "application/json" },
        customMetadata: { updatedAt },
      });

      return c.json({ updatedAt });
    },
  );

export default app;
export type AppType = typeof app;
