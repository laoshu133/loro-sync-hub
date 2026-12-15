import { redirect } from "next/navigation";
import { currentUser } from "@/lib/auth";
import { readSiteSetup } from "@/lib/registration";
import { AccountScreen } from "@/components/account-screen";
import { LoginForm } from "./login-form";

export const dynamic = "force-dynamic";

export default async function LoginPage() {
  if (await currentUser()) redirect("/");
  if (!(await readSiteSetup()).initialized) redirect("/register");
  return <AccountScreen title="Loro Sync Hub" description="Sign in to your self-hosted workspace.">
    <LoginForm />
  </AccountScreen>;
}
