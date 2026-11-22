import type { Modal } from "obsidian";
import type EmailTrackerPlugin from "../main";

/**
 * Close `modal` as soon as the tracker locks, so email details (subjects, senders,
 * filters) don't stay on screen after an auto-lock. Call from onOpen; it unsubscribes
 * itself when the modal closes.
 */
export function closeOnLock(modal: Modal, plugin: EmailTrackerPlugin): void {
	const unsubscribe = plugin.store.onChange((reason) => {
		if (reason === "lock" && plugin.store.locked) modal.close();
	});
	const onClose = modal.onClose.bind(modal);
	modal.onClose = () => {
		unsubscribe();
		onClose();
	};
}
