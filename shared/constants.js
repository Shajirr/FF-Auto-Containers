// Values shared by the background script, the popup and the Options page.

// Colours and icons Firefox offers for containers (contextual identities)
export const COLORS = ['blue', 'turquoise', 'green', 'yellow', 'orange', 'red', 'pink', 'purple', 'toolbar'];
// prettier-ignore
export const ICONS = ['fingerprint', 'briefcase', 'dollar', 'cart', 'vacation',
  'gift', 'food', 'fruit', 'pet', 'tree', 'chill', 'circle', 'fence'];

// Temporary containers are named tmp_<number>; all other containers count as permanent
export const TEMP_CONTAINER_PREFIX = 'tmp_';
const TEMP_CONTAINER_PATTERN = /^tmp_\d+$/;

// Whether a container with this name is a temporary container
export const isTempContainerName = (name) => TEMP_CONTAINER_PATTERN.test(name ?? '');
