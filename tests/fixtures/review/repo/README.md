# TEST-notes

A tiny notes service over HTTP, built on Bun.

- `GET /notes` lists the notes
- `POST /notes` adds a note (needs the `x-token` header)
- `GET /admin/users` lists the people who have written notes
- `DELETE /admin/notes` removes every note

Run it with `bun src/server.ts`. Run the tests with `bun test`.

Planned: finding a note by a word in its title.
