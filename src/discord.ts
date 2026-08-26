/**
 * Posting to Discord. One incoming webhook, one channel, outbound only — there is no bot and no
 * endpoint for Discord to call back into.
 */

/**
 * Send one message. Never throws and never rejects: a nudge is the least important thing the
 * Worker does, and a webhook outage must not surface as a failed scheduled run.
 *
 * Returns whether it was delivered, which is what the tests assert on.
 */
export async function postToDiscord(env: Env, content: string): Promise<boolean> {
	if (!env.DISCORD_WEBHOOK_URL) return false;

	try {
		const response = await fetch(env.DISCORD_WEBHOOK_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ content }),
		});
		if (!response.ok) {
			console.error(`Discord webhook returned ${response.status}`);
		}
		return response.ok;
	} catch (error) {
		console.error("Discord webhook failed", error);
		return false;
	}
}
