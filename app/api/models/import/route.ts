import { NextRequest, NextResponse } from 'next/server';
import { toErrorMessage } from '@/lib/api-errors';
import { requireAdmin } from '@/lib/auth-helpers';
import db from '@/lib/database';
import { MAX_IMPORT_BYTES, ModelImportError, parseModelWorkbook, replaceFppModels, type ModelImportRow } from '@/lib/model-import';

export async function POST(request: NextRequest) {
  try {
    await requireAdmin();
  } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    // Get the uploaded file from FormData
    const formData = await request.formData();
    const file = formData.get('file') as File;

    if (!file) {
      return NextResponse.json({ 
        error: 'No file uploaded' 
      }, { status: 400 });
    }

    // Validate file type
    if (!file.name.endsWith('.xlsx') && !file.name.endsWith('.xls')) {
      return NextResponse.json({ 
        error: 'Invalid file type. Please upload an Excel file (.xlsx or .xls)' 
      }, { status: 400 });
    }

    if (file.size > MAX_IMPORT_BYTES) {
      return NextResponse.json({
        error: `The file is too large (${Math.round(file.size / 1024 / 1024)} MB). The most the import reads is ${MAX_IMPORT_BYTES / 1024 / 1024} MB.`
      }, { status: 413 });
    }

    // Read the first sheet: its first row names the columns, the rest are models
    let data: ModelImportRow[];
    try {
      data = parseModelWorkbook(await file.arrayBuffer());
    } catch (error) {
      if (error instanceof ModelImportError) {
        return NextResponse.json({ error: error.message, problems: error.problems }, { status: 400 });
      }
      throw error;
    }

    if (data.length === 0) {
      return NextResponse.json({ 
        error: 'Excel file is empty or has no data' 
      }, { status: 400 });
    }

    // Replace the models all at once: if any row can't be stored, the existing models are kept
    let imported: number;
    try {
      ({ imported } = replaceFppModels(db, data));
    } catch (error) {
      if (error instanceof ModelImportError) {
        return NextResponse.json({ error: error.message, problems: error.problems }, { status: 400 });
      }
      throw error;
    }

    return NextResponse.json({
      success: true,
      imported,
      total: data.length,
      message: `Successfully imported ${imported} models`
    });

  } catch (error) {
    console.error('Import error:', error);
    return NextResponse.json({ 
      error: toErrorMessage(error, 'Failed to import file')
    }, { status: 500 });
  }
}
