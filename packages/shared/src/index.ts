import { z } from 'zod';
export const ProductSchema=z.object({id:z.string().min(1),name:z.string().min(1),description:z.string(),price:z.number().finite().nonnegative(),currency:z.string().length(3).default('USD'),available:z.boolean()});
export type Product=z.infer<typeof ProductSchema>;
export const CartItemSchema=z.object({productId:z.string().min(1),quantity:z.number().int().positive()});
export type CartItem=z.infer<typeof CartItemSchema>;
export const CreateOrderSchema=z.object({items:z.array(CartItemSchema).min(1),email:z.string().email(),idempotencyKey:z.string().min(8).max(128)});
export type CreateOrderInput=z.infer<typeof CreateOrderSchema>;
export const ErrorResponseSchema=z.object({error:z.object({code:z.string(),message:z.string()})});
export type ErrorResponse=z.infer<typeof ErrorResponseSchema>;
export interface Logger { info(fields:Record<string,unknown>,message:string):void; warn(fields:Record<string,unknown>,message:string):void; error(fields:Record<string,unknown>,message:string):void }
