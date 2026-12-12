import type { S3SdDisplayPads } from './s3-sd-display-pad-decoder';
import type { S3PadSlot } from './s3-pad-state';

// Shared display-only contracts. No dependency on pinned research catalogs.
export type S3SdDisplayMetadata = Readonly<{
    sdTrackId: number;
    networkPath: string;
    title: string;
    artist: string;
    album: string | null;
    performanceStatus: 'unique' | 'missing' | 'ambiguous';
    hasTrackData: boolean;
    hasQuickCues: boolean;
    hasLoops: boolean;
    provenance: 'SD_IMAGE_DISPLAY_ONLY';
}>;

export type S3SdDisplayPadEntry = Readonly<{
    metadata: S3SdDisplayMetadata;
    // null means no unique PerformanceData row, NOT an empty pad bank.
    pads: S3SdDisplayPads | null;
}>;

export type S3SdDisplayPadList = Readonly<{ list(): readonly S3SdDisplayPadEntry[] }>;

export type S3SavedTimelineMarker = Readonly<{
    slot: S3PadSlot;
    label: string | null;
    colorHex: string | null;
    startSeconds: number;
    endSeconds: number | null;
}>;

export type S3SavedPadTimeline = Readonly<{
    durationSeconds: number;
    cues: readonly S3SavedTimelineMarker[];
    loops: readonly S3SavedTimelineMarker[];
}>;
