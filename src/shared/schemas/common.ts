import { z } from "./z"

// ID
export const idSchema = z.string().uuid()
