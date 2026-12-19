/** Explicit component height screen; also accepted as board_release's `heights` file. */
export const HEIGHT_INPUT_FILE = 'component-height-screens.json';
export interface HeightInput {
 ref: string;
 height_above_surface_mm: number | null;
 basis?: string;
 source?: string;
}
export interface HeightScreen { entries: HeightInput[] }
