export const requireValue = <T>(value: T | null | undefined): T => {
  if (value === undefined || value === null) {
    throw new Error("Expected the test value to be present.");
  }
  return value;
};
