import { Logo } from "@/components/logo";

export default function OAuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col bg-bg">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b px-6">
        <Logo size={24} />
        <span className="font-semibold tracking-tight text-ink">Crest</span>
      </header>
      <main className="flex flex-1 items-center justify-center p-6 md:p-10">
        <div className="w-full max-w-sm">{children}</div>
      </main>
    </div>
  );
}
