import Link from "next/link";

export default function Home() {
  return (
    <main>
      <p>Payload CMS · Local backup and recovery playground</p>
      <h1>Payload Backups</h1>
      <p>
        Use Payload Admin to manage synthetic content. Backups and recovery run through Payload Jobs
        and the independent developer CLI.
      </p>
      <p>
        <Link href="/admin">Open Payload Admin →</Link>
      </p>
      <ul>
        <li>Content: Authors, Projects, Entries, and local Media</li>
        <li>Backups: scheduled Payload Jobs with local storage and optional age encryption</li>
        <li>
          Restore: isolated database <code>payload_backups_recovery</code> through the package CLI
        </li>
      </ul>
    </main>
  );
}
