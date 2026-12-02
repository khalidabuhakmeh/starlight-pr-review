/** GraphQL operations, verbatim from spikes/s3-graphql.mjs (FINDINGS-S3.md) unless marked NEW. */

export const Q_VIEWER_PR = `query($owner:String!,$name:String!,$number:Int!){
  viewer{ login avatarUrl(size:64) }
  repository(owner:$owner,name:$name){ pullRequest(number:$number){
    id number state isDraft headRefOid baseRefOid author{login avatarUrl(size:64)}
    files(first:100){ nodes{ path viewerViewedState additions deletions changeType } }
  } } }`;

export const Q_PENDING = `query($owner:String!,$name:String!,$number:Int!){
  viewer{ login }
  repository(owner:$owner,name:$name){ pullRequest(number:$number){
    reviews(states:PENDING,first:20){ nodes{ id databaseId state body author{login} commit{oid} comments(first:50){ totalCount } } }
  } } }`;

export const M_ADD_REVIEW = `mutation($input:AddPullRequestReviewInput!){
  addPullRequestReview(input:$input){ pullRequestReview{ id databaseId state commit{oid} author{login} } } }`;

export const M_ADD_THREAD = `mutation($input:AddPullRequestReviewThreadInput!){
  addPullRequestReviewThread(input:$input){ thread{ id isResolved path line startLine originalLine originalStartLine diffSide startDiffSide subjectType
    comments(first:5){ nodes{ id databaseId body state path } } } } }`;

export const M_UPDATE_COMMENT = `mutation($id:ID!,$body:String!){
  updatePullRequestReviewComment(input:{pullRequestReviewCommentId:$id,body:$body}){ pullRequestReviewComment{ id body state } } }`;

export const M_DELETE_COMMENT = `mutation($id:ID!){
  deletePullRequestReviewComment(input:{id:$id}){ pullRequestReview{ id state comments(first:20){ totalCount } } pullRequestReviewComment{ id } } }`;

export const M_SUBMIT = `mutation($input:SubmitPullRequestReviewInput!){
  submitPullRequestReview(input:$input){ pullRequestReview{ id state body submittedAt url } } }`;

/** NEW (idempotency): all comments of one review, paginated. */
export const Q_REVIEW_COMMENTS = `query($id:ID!,$after:String){
  node(id:$id){ ... on PullRequestReview{ comments(first:100,after:$after){ nodes{ id databaseId body path state } pageInfo{ hasNextPage endCursor } } } } }`;

/** NEW (idempotency): resolve the thread id owning an adopted comment. Paginated; shape follows Q_THREADS. */
export const Q_REVIEW_THREADS = `query($owner:String!,$name:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$name){ pullRequest(number:$number){
    reviewThreads(first:100,after:$after){ nodes{ id isResolved path line startLine subjectType comments(first:20){ nodes{ id databaseId body state path } } }
      pageInfo{ hasNextPage endCursor } } } } }`;

/** NEW (T1.17): per-file viewer state for every file of the PR, paginated. Fields follow Q_VIEWER_PR / S-3. */
export const Q_FILE_VIEWED = `query($owner:String!,$name:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$name){ pullRequest(number:$number){
    files(first:100,after:$after){ nodes{ path viewerViewedState } pageInfo{ hasNextPage endCursor } } } } }`;

/** NEW (T1.17): lean variants of the S-3 M_MARK / M_UNMARK (same input; they do not echo the whole file list). */
export const M_MARK_VIEWED = `mutation($pr:ID!,$path:String!){ markFileAsViewed(input:{pullRequestId:$pr,path:$path}){ pullRequest{ id } } }`;
export const M_UNMARK_VIEWED = `mutation($pr:ID!,$path:String!){ unmarkFileAsViewed(input:{pullRequestId:$pr,path:$path}){ pullRequest{ id } } }`;

/** NEW (T1.19): all review threads with their first page of comments; `comments.pageInfo` says when Q_THREAD_COMMENTS is needed. */
const ACTOR = "author{ __typename login avatarUrl(size:64) }";
export const Q_THREADS_FULL = `query($owner:String!,$name:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$name){ pullRequest(number:$number){
    reviewThreads(first:50,after:$after){
      nodes{ id path line startLine originalLine diffSide subjectType isResolved isOutdated viewerCanResolve viewerCanUnresolve viewerCanReply
        comments(first:50){ nodes{ id body createdAt url state ${ACTOR} } pageInfo{ hasNextPage endCursor } } }
      pageInfo{ hasNextPage endCursor } } } } }`;
export const Q_THREAD_COMMENTS = `query($id:ID!,$after:String){
  node(id:$id){ ... on PullRequestReviewThread{ comments(first:100,after:$after){ nodes{ id body createdAt url state ${ACTOR} } pageInfo{ hasNextPage endCursor } } } } }`;
export const Q_REVIEW_SUMMARIES = `query($owner:String!,$name:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$name){ pullRequest(number:$number){
    reviews(first:100,after:$after){ nodes{ id state body submittedAt url ${ACTOR} } pageInfo{ hasNextPage endCursor } } } } }`;
export const Q_ISSUE_COMMENTS = `query($owner:String!,$name:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$name){ pullRequest(number:$number){
    comments(first:100,after:$after){ nodes{ id body createdAt url ${ACTOR} } pageInfo{ hasNextPage endCursor } } } } }`;

/** NEW (T1.19): reply inside the viewer's pending review (verified in S-3: pullRequestReviewId is required for it to stay pending). */
export const M_REPLY = `mutation($input:AddPullRequestReviewThreadReplyInput!){
  addPullRequestReviewThreadReply(input:$input){ comment{ id databaseId body state } } }`;
export const M_RESOLVE = `mutation($threadId:ID!){ resolveReviewThread(input:{threadId:$threadId}){ thread{ id isResolved } } }`;
export const M_UNRESOLVE = `mutation($threadId:ID!){ unresolveReviewThread(input:{threadId:$threadId}){ thread{ id isResolved } } }`;

/**
 * One request for several Viewed flips: `m0: markFileAsViewed(...) m1: unmarkFileAsViewed(...) ...`. The document is built only from
 * the fixed field names and the alias index; every path travels as a GraphQL variable (`$p0`, `$p1`, ...), never inside the text.
 */
export function viewedBatch(items: { viewed: boolean }[]): string {
  const vars = items.map((_, i) => `$p${i}:String!`).join(",");
  const fields = items.map((it, i) => `m${i}: ${it.viewed ? "markFileAsViewed" : "unmarkFileAsViewed"}(input:{pullRequestId:$pr,path:$p${i}}){ pullRequest{ id } }`).join(" ");
  return `mutation($pr:ID!,${vars}){ ${fields} }`;
}
