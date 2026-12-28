import { z } from "zod";

const id = z.int().positive();
const timestamp = z.iso.datetime().transform((value) => new Date(value).toISOString());
const user = z.object({ login: z.string().min(1) }).nullish();

// Select the fields we store from GitHub's much larger event payloads.
const envelope = z.object({
  action: z.string().min(1),
  installation: z.object({ id }),
  repository: z.object({
    id,
    full_name: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  }),
});

const content = z.object({
  id,
  user,
  body: z.string().nullable(),
  html_url: z.url({ protocol: /^https$/ }),
  updated_at: timestamp,
});

const issue = content.extend({
  number: id,
  title: z.string().min(1),
  state: z.enum(["open", "closed"]),
});

const comment = envelope.extend({
  action: z.enum(["created", "edited", "deleted"]),
});

export const eventSchemas = {
  pull_request: envelope.extend({
    pull_request: issue.extend({
      merged_at: timestamp.nullable(),
      head: z.object({ ref: z.string() }).optional(),
    }),
  }),
  issues: envelope.extend({ issue }),
  issue_comment: comment.extend({
    issue: z.object({ number: id }),
    comment: content,
  }),
  pull_request_review_comment: comment.extend({
    pull_request: z.object({ number: id }),
    comment: content.extend({
      path: z.string().min(1),
      line: id.nullish(),
      original_line: id.nullish(),
    }),
  }),
};

export type GitHubPullRequestPayload = z.infer<typeof eventSchemas.pull_request>;
export type IssuePayload = z.infer<typeof eventSchemas.issues>;
export type CommentPayload = z.infer<
  typeof eventSchemas.issue_comment | typeof eventSchemas.pull_request_review_comment
>;

export interface Thread {
  installationId: number;
  repositoryId: number;
  number: number;
}
