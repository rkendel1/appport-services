import { useEffect, useState, type ReactNode } from "react";
import { useFeltKit, useQueryState, useSession } from "@feltdb/feltkit/react";
import { Button, EmptyState, ErrorPanel, Form, Loading, PageHeader, Select, Shell, TextField, focusMain, readThemePreference, setThemePreference } from "@stack-ui/react";
import { api } from "../feltkit/_generated/api";
import { Asset } from "./Asset";
import { OperationPage, Waiting } from "./Operation";
import { Overview } from "./Overview";
import { useDoing } from "./shared";

/** `/`, `/waiting`, `/a/<asset>`, `/o/<operation>`, and `/t/<token>`, which is what a label opens. */
export function App() {
  const { session, signInAsDevUser, signOut } = useSession();
  const principal = session?.principal;
  const [path, setPath] = useState(location.pathname);
  const [theme, setTheme] = useState(readThemePreference());
  useEffect(() => { const back = () => setPath(location.pathname); addEventListener("popstate", back); return () => removeEventListener("popstate", back); }, []);
  const go = (href: string) => { history.pushState(null, "", href); setPath(new URL(href, location.href).pathname); focusMain(); scrollTo(0, 0); };
  const knows = principal?.roles.some((r) => r === "technician" || r === "operator") ?? false;
  const [, kind, id] = path.split("/");
  const page = (): ReactNode => {
    if (!session) return <Loading what="who you are" />;
    if (!principal) return <SignIn label={kind === "t"} operatorIssued={!session.devUsers?.length} />;
    const operator = principal.roles.includes("operator");
    if (kind === "t") return <Scanned scanned={location.href} knows={knows} operator={operator} />;
    if (!knows) return <EmptyState title="Scan a label to see what it is on" headingLevel={1} />;
    if (kind === "a" && id) return <Asset key={id} id={id} operator={operator} />;
    if (kind === "o" && id) return <OperationPage key={id} id={id} operator={operator} />;
    if (kind === "waiting") return <Waiting />;
    return <Overview />;
  };
  return (
    <div onClick={(e) => {
      // Links inside a page are links; an ordinary click on one does not reload the application.
      const a = (e.target as Element).closest?.("a[data-in]") as HTMLAnchorElement | null;
      if (a && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.button === 0) { e.preventDefault(); go(a.pathname); }
    }}>
      <Shell
        product={{ name: "Facility Operations", homeHref: "/" }} family={false} otherProducts={[]} onNavigate={go}
        navigation={knows ? [{ id: "facility", label: "Facility", href: "/", current: path === "/" || kind === "a" }, { id: "waiting", label: "Operations", href: "/waiting", current: kind === "waiting" || kind === "o" }] : [{ id: "facility", label: "Facility", href: "/", current: true }]}
        theme={{ preference: theme, onChange: (t) => setTheme(setThemePreference(t)) }}
        account={session?.devUsers?.length ? <Select label="Signed in as" value={principal?.id ?? ""} onChange={(to) => void (to ? signInAsDevUser(to) : signOut())} options={[{ value: "", label: "nobody" }, ...session.devUsers.map((u) => ({ value: u.id, label: u.name ?? u.id }))]} /> : principal && <div className="facility-row"><span className="facility-quiet">{principal.displayName ?? principal.id}</span><Button label="Sign out" variant="ghost" size="sm" onClick={() => void signOut()} /></div>}
      >{page()}</Shell>
    </div>
  );
}

function Scanned({ scanned, knows, operator }: { scanned: string; knows: boolean; operator: boolean }) {
  const { data, isLoading, error } = useQueryState(api.assets.scan, { scanned });
  if (error) return <ErrorPanel message={error.message} />;
  if (isLoading) return <Loading what="what this label is on" />;
  if (!data) return <EmptyState title="Unknown label" body="It is not on anything here." headingLevel={1} />;
  if (knows) return <Asset id={data.asset.id} operator={operator} />;
  return <div className="facility-page"><PageHeader eyebrow={data.place ?? "No location recorded"} title={data.asset.name} description={data.asset.note} /></div>;
}

/** Where people are the operator's to add (AppBoundry in production), they paste the session they were issued. */
function SignIn({ label, operatorIssued }: { label: boolean; operatorIssued: boolean }) {
  const client = useFeltKit(), doing = useDoing();
  const submit = (form: HTMLFormElement) => doing.run(async () => {
    client.setToken(String(new FormData(form).get("session")).trim());
    if (!(await client.session()).principal) throw new Error("That session is not valid, has expired, or was taken back. Ask for a new one.");
  });
  return (
    <div className="facility-page">
      <PageHeader title={label ? "Sign in to see what this label is on" : "Sign in to see the facility"} description="A label says which thing this is. What you may see of it and do with it depends on who you are." />
      {operatorIssued ? <Form submitLabel="Sign in" busy={doing.busy} onSubmit={(e) => void submit(e.target as HTMLFormElement)}><TextField name="session" type="password" autocomplete="off" label="Session" hint="Issued to you by whoever operates this application." required /></Form> : <p className="facility-quiet">Choose someone above.</p>}
      {doing.shown}
    </div>
  );
}
