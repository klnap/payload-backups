import Link from "next/link";

export default function Home() {
  return (
    <main>
      <p>Payload CMS · Local backup and recovery playground</p>
      <h1>Payload Backups</h1>
      <p>
        Use the native Payload Admin to manage sample content and inspect real PostgreSQL snapshots,
        artifact verification, and restore metadata.
      </p>
      <p>
        <Link href="/admin">Open Payload Admin →</Link>
      </p>
      <ul>
        <li>Content: Authors, Projects, Entries, and local Media</li>
        <li>Backups: local filesystem storage with real pg_dump/pg_restore and age encryption</li>
        <li>
          Restore: isolated database <code>payload_backups_recovery</code> through the package CLI
        </li>
      </ul>
    </main>
  );
}
