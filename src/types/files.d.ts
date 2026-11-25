/** SQL files imported with `{ type: "file" }` resolve to their (embedded) path. */
declare module "*.sql" {
  const path: string;
  export default path;
}
