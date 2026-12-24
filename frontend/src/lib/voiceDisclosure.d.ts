export declare const VOICE_DISCLOSURE_KEY: string;
export declare const VOICE_DISCLOSURE_TEXT: string;
export declare function hasVoiceDisclosureAcknowledgement(storage?: Storage): boolean;
export declare function confirmVoiceDisclosure(
  confirmFn?: ((message: string) => boolean) | null,
  storage?: Storage
): boolean;
