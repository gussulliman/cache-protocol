/**
 * One-shot script to generate a Venice API key bound to the vault contract.
 *
 * Why this exists as a script (vs. running `cast wallet sign` locally): keeps
 * OPERATOR_PRIVATE_KEY off the operator's laptop entirely. Run this once via
 * `railway run npm run generate-venice-key` — the key never leaves Railway,
 * the script prints the resulting Venice API key, you paste it into Railway's
 * VENICE_API_KEY env var and re-deploy. Done.
 *
 * Flow (per LAUNCH_RUNBOOK Part 8):
 *   1. GET  api.venice.ai/api_keys/generate_web3_key?address=$VAULT&apiKeyType=API_INFERENCE
 *      → returns { token: "0x..." } — a one-time challenge
 *   2. Sign the token with operator's EOA key (personal_sign / EIP-191)
 *   3. POST api.venice.ai/api_keys/generate_web3_key with the signature
 *      → returns { apiKey: "sk-..." } — the actual API key (shown ONCE)
 *
 * Venice verifies via ERC-1271: it calls vault.isValidSignature(hash, sig)
 * which checks `ecrecover(hash, sig) == authorizedSigner`. So the prereq is
 * that the vault's authorizedSigner has already been set to the operator's
 * address — i.e. LAUNCH_RUNBOOK Part 7 is done.
 *
 * Idempotency: this is NOT idempotent. Each run creates a fresh Venice key.
 * Run it once. If you lose the key, run again and rotate.
 *
 * Run:  npm run generate-venice-key
 */
import {env} from "./lib/env.js";
import {account} from "./lib/viem.js";

// Venice's web3 key endpoint. Single path supports GET (returns a JWT
// challenge bound to the address) and POST (with signed challenge → API key).
const VENICE_GENERATE_URL = "https://api.venice.ai/api/v1/api_keys/generate_web3_key";
// Venice's enum value. The original LAUNCH_RUNBOOK said `API_INFERENCE` but
// the live API rejects that — correct value (per docs.venice.ai 2026-05) is
// just `INFERENCE`. `ADMIN` is the only other valid value.
const API_KEY_TYPE = "INFERENCE";

// Venice wraps both challenge and key responses in { success, data: {…} }.
type ChallengeResponse = {success: boolean; data: {token: string}};
type IssueResponse = {
    success: boolean;
    data: {
        apiKey: string;
        apiKeyType: string;
        id: string;
        description?: string;
        expiresAt?: string | null;
    };
};

async function fetchChallenge(): Promise<string> {
    const url = `${VENICE_GENERATE_URL}?address=${env.vaultAddress}&apiKeyType=${API_KEY_TYPE}`;
    const res = await fetch(url);
    if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`Venice GET challenge -> ${res.status}: ${body.slice(0, 200)}`);
    }
    const json = (await res.json()) as ChallengeResponse;
    const token = json?.data?.token;
    if (!token || typeof token !== "string") {
        throw new Error(`Venice GET challenge: missing/invalid data.token field (got ${JSON.stringify(json)})`);
    }
    return token;
}

async function signChallenge(token: string): Promise<`0x${string}`> {
    // Personal_sign / EIP-191. Signing the token AS A STRING (matching the
    // `cast wallet sign "$TOKEN"` reference flow from the runbook). Venice's
    // backend hashes the same way before calling isValidSignature.
    return await account.signMessage({message: token});
}

async function postSignature(token: string, signature: `0x${string}`): Promise<string> {
    const res = await fetch(VENICE_GENERATE_URL, {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({
            address: env.vaultAddress,
            token,
            signature,
            apiKeyType: API_KEY_TYPE,
        }),
    });
    if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(
            `Venice POST sig -> ${res.status}: ${body.slice(0, 500)}\n` +
            `Most likely cause: vault.authorizedSigner() doesn't match operator address.\n` +
            `  Operator address: ${account.address}\n` +
            `  Vault address:    ${env.vaultAddress}\n` +
            `Run LAUNCH_RUNBOOK Part 7 (setAuthorizedSigner) from the Safe first.`,
        );
    }
    const json = (await res.json()) as IssueResponse;
    const apiKey = json?.data?.apiKey;
    if (!apiKey || typeof apiKey !== "string") {
        throw new Error(`Venice POST sig: missing/invalid data.apiKey field (got ${JSON.stringify(json)})`);
    }
    return apiKey;
}

async function main() {
    console.log(`Venice key generation @ ${new Date().toISOString()}`);
    console.log(`  Vault:    ${env.vaultAddress}`);
    console.log(`  Operator: ${account.address} (must match vault.authorizedSigner)`);
    console.log("");

    console.log("[1/3] Fetching challenge from Venice...");
    const token = await fetchChallenge();
    console.log(`      ✓ got challenge (${token.slice(0, 18)}…${token.slice(-6)})`);

    console.log("[2/3] Signing challenge with operator key (personal_sign)...");
    const signature = await signChallenge(token);
    console.log(`      ✓ signed (${signature.slice(0, 18)}…${signature.slice(-6)})`);

    console.log("[3/3] Posting signature back, requesting API key...");
    const apiKey = await postSignature(token, signature);
    console.log(`      ✓ Venice issued an API key`);
    console.log("");

    console.log("══════════════════════════════════════════════════════════════════");
    console.log(" VENICE API KEY — copy NOW, this is the only time you'll see it:");
    console.log("══════════════════════════════════════════════════════════════════");
    console.log("");
    console.log(`  ${apiKey}`);
    console.log("");
    console.log("══════════════════════════════════════════════════════════════════");
    console.log("");
    console.log("Next steps:");
    console.log("  1. Paste into Railway → cache → Variables → VENICE_API_KEY");
    console.log("  2. (Optional) Save a backup copy in 1Password");
    console.log("  3. Railway will auto-redeploy with the new var");
    console.log("  4. Verify: curl https://api.venice.ai/api/v1/models \\");
    console.log("              -H \"Authorization: Bearer $VENICE_API_KEY\" | head -20");
}

main().catch((e) => {
    console.error("");
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
});
