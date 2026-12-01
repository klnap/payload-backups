import type { ReactNode } from "react";

export const metadata = { title: "Payload Backups Playground" };

export default function FrontendLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body
        style={{
          fontFamily: "system-ui",
          margin: "3rem auto",
          maxWidth: 820,
          padding: "0 1rem",
          lineHeight: 1.6,
        }}
      >
        {children}
      </body>
    </html>
  );
}
