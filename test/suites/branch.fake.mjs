// The fake Claude's replies for branch.mjs: an edit (a rewind to before it leaves the file).
export default [
  { match: /^Change "(\w+)" to "(\w+)" in (\S+)\./, steps: (m) => [{ tool: 'Edit', input: { file_path: m[3], old_string: m[1], new_string: m[2] }, ask: false }, { text: 'done' }] },
];
