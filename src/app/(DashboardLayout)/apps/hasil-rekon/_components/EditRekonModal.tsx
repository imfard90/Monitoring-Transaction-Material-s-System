'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { Loader2, Plus, Trash2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useState } from 'react';
import { Controller, useFieldArray, useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ModalDialog } from '@/components/ui/modal-dialog';
import { sanitizeDigits } from '@/lib/utils';
import { getRekonEditData, submitEditRekon } from '../_actions/edit-rekon-actions';
import type { HasilRekonData } from '../_actions/rekon-actions';

const editItemSchema = z
    .object({
        item_id: z.string().optional(),
        designator_id: z.number(),
        sap_out_item_id: z.string(),
        new_qty: z
            .number({ error: 'Qty wajib diisi dengan angka yang valid' })
            .finite()
            .int()
            .min(1, 'Qty minimal 1'),
        old_qty: z.number(),
        max_qty: z.number(),
        material_name: z.string(),
        material_code: z.string(),
    })
    .refine((data) => data.new_qty <= data.max_qty, {
        message: 'Qty melebihi sisa yang tersedia',
        path: ['new_qty'],
    });

const editRekonSchema = z.object({
    items: z.array(editItemSchema).min(1, 'Minimal 1 material'),
});

type EditRekonFormValues = z.infer<typeof editRekonSchema>;

interface EditRekonModalProps {
    isOpen: boolean;
    onClose: () => void;
    rowData: HasilRekonData | null; // This is the row from the table
}

export default function EditRekonModal({ isOpen, onClose, rowData }: EditRekonModalProps) {
    const router = useRouter();
    const formId = useId();
    const [isLoading, setIsLoading] = useState(false);
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [availableSapItems, setAvailableSapItems] = useState<
        {
            designator_id: string | number;
            sap_out_item_id: string | number;
            qty_req: number;
            qty_used: number | null;
            code: string | null;
            description: string | null;
        }[]
    >([]);

    const form = useForm<EditRekonFormValues>({
        resolver: zodResolver(editRekonSchema),
        defaultValues: {
            items: [],
        },
    });

    const { fields, append, remove } = useFieldArray({
        name: 'items',
        control: form.control,
    });

    useEffect(() => {
        if (!isOpen || !rowData) return;

        const fetchData = async () => {
            setIsLoading(true);
            try {
                const res = await getRekonEditData(
                    String(rowData.header_id),
                    String(rowData.sap_out_id)
                );
                if (res.success && res.existingItems && res.sapItems) {
                    setAvailableSapItems(res.sapItems);

                    // Populate existing items
                    const mappedItems = res.existingItems.map(
                        (item: {
                            item_id: string | number;
                            designator_id: string | number;
                            current_qty: number;
                            description: string | null;
                            code: string | null;
                        }) => {
                            // Find this item in sapItems to know its sap_out_item_id and available limit
                            const sapItem = res.sapItems.find(
                                (s: {
                                    designator_id: string | number;
                                    qty_req: string | number;
                                    qty_used: string | number | null;
                                    sap_out_item_id: string | number;
                                    code: string | null;
                                    description: string | null;
                                }) => Number(s.designator_id) === Number(item.designator_id)
                            );
                            const qty_req = sapItem ? Number(sapItem.qty_req) : 0;
                            const qty_used = sapItem ? Number(sapItem.qty_used) : 0;
                            // The item.current_qty is already included in qty_used. So max editable is:
                            const max_qty = qty_req - qty_used + item.current_qty;

                            return {
                                item_id: String(item.item_id),
                                designator_id: Number(item.designator_id),
                                sap_out_item_id: String(sapItem?.sap_out_item_id || ''),
                                new_qty: item.current_qty,
                                old_qty: item.current_qty,
                                max_qty: max_qty,
                                material_name: item.description || '',
                                material_code: item.code || '',
                            };
                        }
                    );

                    form.reset({ items: mappedItems });
                } else {
                    toast.error(res.error || 'Gagal memuat data');
                    onClose();
                }
            } catch (_err) {
                toast.error('Terjadi kesalahan sistem');
                onClose();
            } finally {
                setIsLoading(false);
            }
        };

        fetchData();
    }, [isOpen, rowData, form, onClose]);

    const onSubmit = async (values: EditRekonFormValues) => {
        if (!rowData) return;
        setIsSubmitting(true);
        try {
            const res = await submitEditRekon(
                String(rowData.header_id),
                String(rowData.sap_out_id),
                values.items
            );

            if (res.success) {
                toast.success('Berhasil menyimpan perubahan rekon');
                onClose();
                router.refresh();
            } else {
                toast.error(res.error || 'Gagal menyimpan');
            }
        } catch (_e) {
            toast.error('Terjadi kesalahan sistem');
        } finally {
            setIsSubmitting(false);
        }
    };

    const addMaterial = () => {
        // Filter out items already in the form
        const currentItems = form.getValues('items');
        const availableToAdd = availableSapItems.filter(
            (sap) =>
                !currentItems.some((i) => Number(i.designator_id) === Number(sap.designator_id))
        );

        if (availableToAdd.length === 0) {
            toast.warning('Semua material di SAP ini sudah masuk rekon.');
            return;
        }

        const firstAvailable = availableToAdd[0];
        const max_qty = Number(firstAvailable.qty_req) - Number(firstAvailable.qty_used);

        append({
            item_id: undefined,
            designator_id: Number(firstAvailable.designator_id),
            sap_out_item_id: String(firstAvailable.sap_out_item_id),
            new_qty: 0,
            old_qty: 0,
            max_qty: max_qty,
            material_code: firstAvailable.code || '',
            material_name: firstAvailable.description || '',
        });
    };

    return (
        <ModalDialog
            isOpen={isOpen}
            onClose={onClose}
            title={`Edit Rekon: ${rowData?.trx_id}`}
            description="Sesuaikan kuantitas material yang direkonsiliasi sesuai batas sisa SAP Out."
            className="sm:max-w-175"
            preventOutsideClose
            footer={
                isLoading ? undefined : (
                    <>
                        <Button
                            type="button"
                            variant="outline"
                            onClick={onClose}
                            disabled={isSubmitting}
                        >
                            Batal
                        </Button>
                        <Button type="submit" form={formId} disabled={isSubmitting}>
                            {isSubmitting ? (
                                <>
                                    <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                                    Menyimpan...
                                </>
                            ) : (
                                'Simpan Perubahan'
                            )}
                        </Button>
                    </>
                )
            }
        >
            {isLoading ? (
                <div className="py-10 flex justify-center">
                    <Loader2 className="w-8 h-8 animate-spin text-primary" />
                </div>
            ) : (
                <form id={formId} onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
                    <div className="space-y-3">
                        {fields.map((field, index) => {
                            const err = form.formState.errors.items?.[index]?.new_qty;
                            return (
                                <div
                                    key={field.id}
                                    className="flex flex-col sm:flex-row sm:items-start gap-3 p-4 border border-border/70 rounded-xl bg-muted/40"
                                >
                                    <div className="flex-1 min-w-0 space-y-1">
                                        <div className="font-medium text-sm text-foreground">
                                            <span className="font-mono text-primary dark:text-blue-400 font-semibold">
                                                {field.material_code}
                                            </span>{' '}
                                            - {field.material_name}
                                        </div>
                                        <div className="text-xs text-muted-foreground tabular-nums">
                                            Maksimal Kuantitas: {field.max_qty}
                                        </div>
                                    </div>

                                    <div className="flex items-start gap-2 shrink-0">
                                        <div className="w-28 flex flex-col gap-1">
                                            <Controller
                                                control={form.control}
                                                name={`items.${index}.new_qty`}
                                                render={({ field: qtyField }) => (
                                                    <Input
                                                        id={`rekon_new_qty_${index}`}
                                                        aria-label={`Kuantitas baru untuk ${field.material_name}`}
                                                        type="text"
                                                        inputMode="numeric"
                                                        placeholder="0"
                                                        className="text-right font-mono tabular-nums"
                                                        value={
                                                            qtyField.value === 0 ||
                                                            Number.isNaN(qtyField.value)
                                                                ? ''
                                                                : String(qtyField.value)
                                                        }
                                                        onChange={(e) => {
                                                            const digits = sanitizeDigits(
                                                                e.target.value
                                                            );
                                                            qtyField.onChange(
                                                                digits === ''
                                                                    ? Number.NaN
                                                                    : Number(digits)
                                                            );
                                                        }}
                                                    />
                                                )}
                                            />
                                            {err && (
                                                <span className="text-xs text-destructive">
                                                    {err.message}
                                                </span>
                                            )}
                                        </div>

                                        {!field.item_id && (
                                            <Button
                                                type="button"
                                                variant="ghost"
                                                size="icon"
                                                aria-label="Hapus baris item"
                                                className="text-destructive hover:text-destructive hover:bg-destructive/10 shrink-0"
                                                onClick={() => remove(index)}
                                            >
                                                <Trash2 className="w-4 h-4" />
                                            </Button>
                                        )}
                                    </div>
                                </div>
                            );
                        })}
                    </div>

                    <Button
                        type="button"
                        variant="outline"
                        onClick={addMaterial}
                        className="w-full"
                    >
                        <Plus className="w-4 h-4 mr-2" />
                        Tambah Material
                    </Button>
                </form>
            )}
        </ModalDialog>
    );
}
