import {
  PrismaClient,
  UserRole,
  ComponentCategory,
  AssetCategory,
  AssetCondition,
  IndentStatus,
  ApprovalStatus,
  RequestStatus,
  Nature,
  DurationUnit,
  NotificationType,
  InventoryEventType,
  ConversationType,
} from '@prisma/client';
import { CATEGORY_DEPRECIATION_DEFAULTS } from '../src/depreciation/category-depreciation-defaults';
import { VaultCryptoService } from '../src/integrations/vault-crypto.service';
import * as bcrypt from 'bcrypt';

const prisma = new PrismaClient();

const daysFromNow = (n: number) => new Date(Date.now() + n * 24 * 60 * 60 * 1000);

async function main() {
  console.log('Seeding from scratch...');

  // --- Departments ---
  // Only real organisational departments. The INVENTORY / PROCUREMENT / FINANCE
  // roles are cross-departmental by design — they don't belong to a single
  // department, so we don't create fake departments for them either.
  const electronic = await prisma.department.create({ data: { name: 'Electronic' } });
  const design     = await prisma.department.create({ data: { name: 'Design' } });
  const software   = await prisma.department.create({ data: { name: 'Software' } });
  const webApp     = await prisma.department.create({ data: { name: 'Web App',    parentId: software.id } });
  const mobileApp  = await prisma.department.create({ data: { name: 'Mobile App', parentId: software.id } });
  console.log(`  ✓ 5 departments`);

  // --- Users (password = "password123" for all) ---
  const passwordHash = await bcrypt.hash('password123', 10);

  // The Super Admin users page shows the readable password for accounts whose
  // password an admin set. The seed *is* that admin — it knows the plaintext it
  // just hashed — so populate the encrypted side-copy too. Without this every
  // seeded account reads "Not recorded" and the column looks broken in a fresh
  // environment.
  //
  // Spread into each create below rather than repeated: there are a dozen
  // insert sites and they must not drift apart.
  //
  // Falls back to {} when VAULT_SECRET_KEY is absent so seeding a bare checkout
  // still works — the accounts simply read "Not recorded", which is true.
  const visiblePassword = (() => {
    try {
      const { encrypted, iv, authTag } = new VaultCryptoService().encrypt('password123');
      return {
        visiblePasswordEnc: encrypted,
        visiblePasswordIv: iv,
        visiblePasswordAuthTag: authTag,
        visiblePasswordSetByName: 'Seed',
        visiblePasswordSetAt: new Date(),
      };
    } catch {
      console.log('  ! VAULT_SECRET_KEY not set — seeded accounts will show "Not recorded" for password');
      return {};
    }
  })();

  const superAdmin = await prisma.user.create({
    data: { email: 'superadmin@example.com', password: passwordHash, ...visiblePassword, name: 'Super Admin', role: UserRole.SUPER_ADMIN },
  });
  const admin1 = await prisma.user.create({
    data: {
      email: 'admin1@example.com', password: passwordHash, ...visiblePassword, name: 'Admin One',
      role: UserRole.ADMIN, departmentId: electronic.id,
      adminDepartments: { create: [{ departmentId: electronic.id }] },
    },
  });
  const admin2 = await prisma.user.create({
    data: {
      email: 'admin2@example.com', password: passwordHash, ...visiblePassword, name: 'Admin Two',
      role: UserRole.ADMIN, departmentId: software.id,
      adminDepartments: {
        create: [
          { departmentId: software.id },
          { departmentId: webApp.id },
          { departmentId: mobileApp.id },
        ],
      },
    },
  });

  const manager1 = await prisma.user.create({
    data: { email: 'manager1@example.com', password: passwordHash, ...visiblePassword, name: 'Manager One', role: UserRole.MANAGER, departmentId: electronic.id },
  });
  const manager2 = await prisma.user.create({
    data: { email: 'manager2@example.com', password: passwordHash, ...visiblePassword, name: 'Manager Two', role: UserRole.MANAGER, departmentId: software.id },
  });

  const user1 = await prisma.user.create({
    data: {
      email: 'user1@example.com', password: passwordHash, ...visiblePassword, name: 'User One',
      role: UserRole.USER, departmentId: electronic.id,
      managers: { create: { managerId: manager1.id } },
    },
  });
  const user2 = await prisma.user.create({
    data: {
      email: 'user2@example.com', password: passwordHash, ...visiblePassword, name: 'User Two',
      role: UserRole.USER, departmentId: webApp.id,
      managers: { create: { managerId: manager2.id } },
    },
  });
  const user3 = await prisma.user.create({
    data: {
      email: 'user3@example.com', password: passwordHash, ...visiblePassword, name: 'User Three',
      role: UserRole.USER, departmentId: mobileApp.id,
      managers: { create: { managerId: manager2.id } },
    },
  });

  // LAB is cross-department by default. Specific dept-assignments live in
  // adminDepartments (start empty here → behaves as legacy "global lab"; admins
  // can scope it to specific departments via User Management).
  const labUser = await prisma.user.create({ data: { email: 'lab@example.com', password: passwordHash, ...visiblePassword, name: 'Lab Viewer', role: UserRole.LAB } });

  // INVENTORY / PROCUREMENT / FINANCE see every department by role definition,
  // so they don't get a primary departmentId — there's no per-dept scoping to apply.
  const procurementUsr = await prisma.user.create({ data: { email: 'procurement@example.com',     password: passwordHash, ...visiblePassword, name: 'Procurement Manager', role: UserRole.PROCUREMENT } });
  const inventoryUsr   = await prisma.user.create({ data: { email: 'inventory_admin@example.com', password: passwordHash, ...visiblePassword, name: 'Inventory Admin',     role: UserRole.INVENTORY } });
  const financeUsr     = await prisma.user.create({ data: { email: 'finance@example.com',         password: passwordHash, ...visiblePassword, name: 'Finance Manager',     role: UserRole.FINANCE } });
  // ASSOCIATE_FINANCE — read-only finance assistant. Same Fixed Assets + Payments
  // visibility as FINANCE but cannot mark indents paid; asset edits go through
  // the DRAFT → submit → FINANCE-approve queue instead of committing directly.
  // Seeded so the dedicated /associate-finance route + proposal flow are testable
  // out of the box without manually creating a user via the SUPER_ADMIN UI.
  await prisma.user.create({ data: { email: 'associate.finance@example.com', password: passwordHash, ...visiblePassword, name: 'Associate Finance', role: UserRole.ASSOCIATE_FINANCE } });
  console.log(`  ✓ 13 users`);

  // --- Projects (1 inactive to test filtering) ---
  const projIoT      = await prisma.project.create({ data: { name: 'IoT Research' } });
  const projHardware = await prisma.project.create({ data: { name: 'Lab Hardware Upgrade' } });
  const projCampus   = await prisma.project.create({ data: { name: 'Smart Campus' } });
  const projLegacy   = await prisma.project.create({ data: { name: 'Legacy Sensor Refresh', isActive: false } });
  console.log(`  ✓ 4 projects (1 inactive)`);

  // --- Inventory items (mix of categories, departments, stock levels) ---
  type ItemSeed = { name: string; category: ComponentCategory; departmentId: string; stock: number; unit: string; rack?: string; container?: string; tray?: string; locked?: boolean };
  // Items are SHARED by default (visible org-wide). Mark `locked: true` only for
  // dept-specific hardware that should stay restricted to the owning department.
  const items: ItemSeed[] = [
    // Electronic — dept-locked (specialised hardware, dev boards, lab tools)
    { name: 'ESP32 DevKit V1',        category: ComponentCategory.ELECTRONIC_ACTIVE,             departmentId: electronic.id, stock: 20,   unit: 'PCS', rack: 'R-1', container: 'C-A', tray: 'T-01', locked: true },
    { name: 'Arduino Uno R3',         category: ComponentCategory.ELECTRONIC_ACTIVE,             departmentId: electronic.id, stock: 8,    unit: 'PCS', rack: 'R-1', container: 'C-A', tray: 'T-02', locked: true },
    { name: 'Soldering Iron 60W',     category: ComponentCategory.ELECTRONICS_TOOLS,             departmentId: electronic.id, stock: 3,    unit: 'PCS',                                          locked: true },
    { name: 'Multimeter Fluke 117',   category: ComponentCategory.ELECTRONICS_TOOLS,             departmentId: electronic.id, stock: 2,    unit: 'PCS',                                          locked: true },
    { name: '3D Printer Filament PLA 1kg', category: ComponentCategory.MECHANICAL_3D_PRINTING,   departmentId: electronic.id, stock: 8,    unit: 'ROLL',                                         locked: true },
    { name: 'PCB FR4 Single-sided 10x10', category: ComponentCategory.PCB_STENCILS,              departmentId: electronic.id, stock: 25,   unit: 'PCS',                                          locked: true },
    { name: 'Allen Key Metric Set',   category: ComponentCategory.MECHANICAL_TOOLS,              departmentId: electronic.id, stock: 4,    unit: 'SET',                                          locked: true },
    { name: 'Raspberry Pi 4 Model B 4GB', category: ComponentCategory.ELECTRONIC_ACTIVE,         departmentId: electronic.id, stock: 0,    unit: 'PCS',                                          locked: true },
    { name: 'Bluetooth Module HC-05', category: ComponentCategory.ELECTRONIC_ACTIVE,             departmentId: mobileApp.id, stock: 6,    unit: 'PCS',                                          locked: true },
    { name: 'Touchscreen 7" HDMI',    category: ComponentCategory.ELECTRONIC_ACTIVE,             departmentId: webApp.id,    stock: 0,    unit: 'PCS',                                          locked: true },

    // Everything below is shared org-wide by default — no explicit flag needed.
    { name: 'Resistor 10kΩ 1%',       category: ComponentCategory.ELECTRONIC_PASSIVE,            departmentId: electronic.id, stock: 500,  unit: 'PCS', rack: 'R-2', container: 'C-B', tray: 'T-01' },
    { name: 'Resistor 1kΩ 1%',        category: ComponentCategory.ELECTRONIC_PASSIVE,            departmentId: electronic.id, stock: 500,  unit: 'PCS', rack: 'R-2', container: 'C-B', tray: 'T-02' },
    { name: 'Capacitor 100nF 50V',    category: ComponentCategory.ELECTRONIC_PASSIVE,            departmentId: electronic.id, stock: 2000, unit: 'PCS', rack: 'R-2', container: 'C-C' },
    { name: 'LED 5mm Red',            category: ComponentCategory.ELECTRONIC_PASSIVE,            departmentId: electronic.id, stock: 300,  unit: 'PCS' },
    { name: 'Breadboard 830-point',   category: ComponentCategory.ELECTRONICS_GENERAL_ACCESSORIES, departmentId: electronic.id, stock: 15,   unit: 'PCS' },
    { name: 'Jumper Wires M-M (40)',  category: ComponentCategory.ELECTRONICS_GENERAL_ACCESSORIES, departmentId: electronic.id, stock: 50,   unit: 'PKT' },
    { name: 'Lead-free Solder Wire 0.6mm', category: ComponentCategory.ELECTRONICS_GENERAL_ACCESSORIES, departmentId: electronic.id, stock: 0, unit: 'ROLL' },
    { name: 'USB Cable Type-C 1m',    category: ComponentCategory.ELECTRONICS_GENERAL_ACCESSORIES, departmentId: webApp.id,    stock: 20,   unit: 'PCS' },
    { name: 'Wireless Mouse',         category: ComponentCategory.ELECTRONICS_GENERAL_ACCESSORIES, departmentId: software.id,  stock: 10,   unit: 'PCS' },
    // General supplies — not tied to any one department, visible org-wide via isShared.
    { name: 'A4 Paper Ream',             category: ComponentCategory.STATIONARY_OFFICE,           departmentId: null, stock: 50,  unit: 'REAM' },
    { name: 'Cleaning Cloth Microfibre', category: ComponentCategory.CLEANING_ITEMS,              departmentId: null, stock: 100, unit: 'PCS' },
    { name: 'Safety Goggles',            category: ComponentCategory.SAFETY_WEARABLE,             departmentId: null, stock: 20,  unit: 'PCS' },
  ];

  // --- Category approval-needed defaults ---
  // Pre-populate the CategorySetting table so indent auto-approval kicks in from boot.
  // Inventory user can flip these anytime in the Table Settings modal.
  await prisma.categorySetting.createMany({
    data: [
      { category: ComponentCategory.ELECTRONIC_PASSIVE,              needsApproval: false },
      { category: ComponentCategory.ELECTRONIC_ACTIVE,               needsApproval: true  },
      { category: ComponentCategory.ELECTRONICS_GENERAL_ACCESSORIES, needsApproval: false },
      { category: ComponentCategory.ELECTRONICS_TOOLS,               needsApproval: true  },
      { category: ComponentCategory.MECHANICAL_TOOLS,                needsApproval: true  },
      { category: ComponentCategory.MECHANICAL_3D_PRINTING,          needsApproval: true  },
      { category: ComponentCategory.PCB_STENCILS,                    needsApproval: true  },
      { category: ComponentCategory.PACKING_MATERIALS,               needsApproval: false },
      { category: ComponentCategory.SAFETY_WEARABLE,                 needsApproval: false },
      { category: ComponentCategory.STATIONARY_OFFICE,               needsApproval: false },
      { category: ComponentCategory.CLEANING_ITEMS,                  needsApproval: false },
    ],
    skipDuplicates: true,
  });
  console.log(`  ✓ Category approval defaults seeded`);

  // --- Category depreciation defaults ---
  // The list itself lives in `src/depreciation/category-depreciation-defaults.ts`
  // so the seed and the runtime bootstrap (DepreciationService.ensureCategoryDefaults,
  // which self-heals a migrated-but-never-seeded database) cannot drift apart.
  // Useful lives are Indian Companies Act 2013, Schedule II; salvage is its
  // standard 5% residual. Finance can override any of them from the UI.
  await prisma.categoryDepreciationDefault.createMany({
    data: CATEGORY_DEPRECIATION_DEFAULTS,
    skipDuplicates: true,
  });
  console.log(`  ✓ Category depreciation defaults seeded (Indian Cos. Act Schedule II)`);

  // Project tag map — a few items are intentionally tagged with multiple projects
  // (e.g. shared electronics stash used across both IoT Research and Smart Campus).
  // Everything else stays untagged so the inventory person can experiment.
  const PROJECT_TAGS: Record<string, string[]> = {
    'ESP32 DevKit V1':           [projIoT.id, projCampus.id],
    'Arduino Uno R3':            [projIoT.id, projCampus.id, projHardware.id],
    'Resistor 10kΩ 1%':          [projIoT.id, projCampus.id],
    'Resistor 1kΩ 1%':           [projIoT.id, projCampus.id],
    'Breadboard 830-point':      [projHardware.id],
    'Jumper Wires M-M (40)':     [projIoT.id, projCampus.id],
    'Soldering Iron 60W':        [projHardware.id],
    'Multimeter Fluke 117':      [projHardware.id],
    '3D Printer Filament PLA 1kg': [projHardware.id, projCampus.id],
    'PCB FR4 Single-sided 10x10': [projIoT.id],
    'Bluetooth Module HC-05':    [projIoT.id],
  };

  const inventoryItems = await Promise.all(
    items.map(it =>
      prisma.inventoryItem.create({
        data: {
          name: it.name,
          category: it.category,
          departmentId: it.departmentId,
          stock: it.stock,
          unit: it.unit,
          status: it.stock === 0 ? 'OUT_OF_STOCK' : it.stock < 10 ? 'LOW_STOCK' : 'AVAILABLE',
          rackAddress: it.rack,
          containerName: it.container,
          trayNumber: it.tray,
          totalReceived: it.stock,
          isShared: !it.locked,
          ...(PROJECT_TAGS[it.name] ? {
            projectLinks: { create: PROJECT_TAGS[it.name].map(pid => ({ projectId: pid })) },
          } : {}),
        },
      })
    )
  );
  const itemByName = (n: string) => inventoryItems.find(i => i.name === n)!;
  console.log(`  ✓ ${inventoryItems.length} inventory items (some tagged across multiple projects)`);

  // --- Fixed Assets ---
  await prisma.fixedAsset.createMany({
    data: [
      { assetTag: 'FA-0001', name: 'Tektronix TBS 1052B Oscilloscope', category: AssetCategory.RND_EQUIPMENT,        departmentId: electronic.id, location: 'Electronics Lab Bench 1', custodianId: admin1.id,   condition: AssetCondition.WORKING },
      { assetTag: 'FA-0002', name: 'Weller WE1010 Soldering Station',  category: AssetCategory.TOOLS_SMALL_INSTRUMENTS, departmentId: electronic.id, location: 'Electronics Lab Bench 2', custodianId: manager1.id, condition: AssetCondition.WORKING },
      { assetTag: 'FA-0003', name: 'Creality Ender 3 V2 3D Printer',   category: AssetCategory.MACHINERIES,          departmentId: electronic.id, location: 'Maker Space',             custodianId: user1.id,    condition: AssetCondition.NEEDS_REPAIR, remarks: 'Extruder clogged, awaiting cleaning kit.' },
      { assetTag: 'FA-0004', name: 'Herman Miller Office Chair',       category: AssetCategory.FURNITURE_FIXTURES,   departmentId: software.id,   location: 'Software Room 2A',       custodianId: admin2.id,   condition: AssetCondition.WORKING },
      { assetTag: 'FA-0005', name: 'Dell Precision 5570 Workstation',  category: AssetCategory.COMPUTERS_IT,         departmentId: webApp.id,     location: 'Web App Pod',             custodianId: user2.id,    condition: AssetCondition.WORKING },
      // Parked in Electronic — that's where the goggles are actually worn (soldering / lab work).
      { assetTag: 'FA-0006', name: 'Safety Goggles Storage Cabinet',   category: AssetCategory.SAFETY_EQUIPMENT,     departmentId: electronic.id,   location: 'Electronics Lab Bench Area', condition: AssetCondition.WORKING },
      { assetTag: 'FA-0007', name: 'Old Multimeter (damaged)',         category: AssetCategory.TOOLS_SMALL_INSTRUMENTS, departmentId: electronic.id, location: 'Scrap Box',             condition: AssetCondition.DAMAGED, remarks: 'Probe broken, retire after audit.' },
    ],
  });
  console.log(`  ✓ 7 fixed assets`);

  // --- Vendor Codes ---
  await prisma.vendorCode.createMany({
    data: [
      { vendorCode: 'RX/RPV/D001', vendorName: 'Robu.in',              productDealt: 'Electronic components & DIY kits', vendorType: 'Distributor', location: 'Bangalore, IN',  email: 'sales@robu.in',          contactNo: '+91-9876543210', contactPerson: 'Rajesh Kumar', category: 'DOMESTIC',     section: 'product', responsive: true },
      { vendorCode: 'RX/RPV/D002', vendorName: 'SilverLine Components', productDealt: 'Passive electronics, PCBs',       vendorType: 'Distributor', location: 'Chennai, IN',    email: 'orders@silverline.in',    contactNo: '+91-9123456789', contactPerson: 'Anita Sharma', category: 'DOMESTIC',     section: 'product', responsive: true },
      { vendorCode: 'RX/RPV/D003', vendorName: 'TechMart Tools',        productDealt: 'Hand tools, soldering equipment', vendorType: 'Retailer',    location: 'Mumbai, IN',     email: 'info@techmart.in',        contactNo: '+91-9988776655', contactPerson: 'Mahesh Patel', category: 'DOMESTIC',     section: 'product', responsive: true },
      { vendorCode: 'RX/RPV/D004', vendorName: 'CourierFast Logistics',  productDealt: 'Express courier services',        vendorType: 'Service',     location: 'Hyderabad, IN',  email: 'biz@courierfast.in',      contactNo: '+91-9555444333', contactPerson: 'Lakshmi N.',   category: 'DOMESTIC',     section: 'service', responsive: true },
      { vendorCode: 'RX/RPV/I001', vendorName: 'Mouser Electronics',     productDealt: 'Semiconductors, ICs',             vendorType: 'Distributor', location: 'Texas, USA',     email: 'orders@mouser.com',       contactNo: '+1-800-346-6873', contactPerson: 'Account Mgr',  category: 'INTERNATIONAL', section: 'product', responsive: true },
      { vendorCode: 'RX/RPV/I002', vendorName: 'Digi-Key Electronics',   productDealt: 'Components, dev boards',          vendorType: 'Distributor', location: 'Minnesota, USA', email: 'web@digikey.com',         contactNo: '+1-800-344-4539', contactPerson: 'Auto-Bot',     category: 'INTERNATIONAL', section: 'product', responsive: false },
    ],
  });
  console.log(`  ✓ 6 vendor codes (1 unresponsive for filter testing)`);

  // --- Vault config (master password = "vault123") ---
  const masterKeyHash = await bcrypt.hash('vault123', 10);
  await prisma.vaultConfig.create({ data: { masterKeyHash, resetEmail: 'superadmin@example.com' } });
  console.log(`  ✓ Vault initialised (master password: vault123)`);

  // --- Indents (range of states for testing Approvals/Finance/Procurement) ---
  let indentSeq = 1;
  const nextIndentNo = () => `IND-${String(indentSeq++).padStart(3, '0')}`;

  // IND-001: fresh PENDING — awaits tech approval by admin1
  await prisma.indent.create({
    data: {
      serialNo: nextIndentNo(),
      projectId: projIoT.id,
      emergency: false,
      grandTotal: 12000,
      currency: 'INR',
      status: IndentStatus.PENDING,
      departmentId: electronic.id,
      createdById: user1.id,
      currentHolder: 'Admin',
      holderSince: new Date(),
      items: {
        create: [
          { name: 'Raspberry Pi 4 Model B 4GB', description: '4GB RAM, full kit', partNumber: 'RPI4-4GB', qty: 2, unit: 'PCS', unitAmount: 4500, currency: 'INR', url: 'https://robu.in/product/raspberry-pi-4-model-b-with-4-gb-ram', purpose: 'IoT gateway prototypes', total: 9000, category: ComponentCategory.ELECTRONIC_ACTIVE },
          { name: 'ESP32 DevKit V1',            description: 'NodeMCU-style',   partNumber: 'ESP32-DEVKIT-V1', qty: 5, unit: 'PCS', unitAmount: 600,  currency: 'INR', url: 'https://robu.in/product/esp32-devkit', purpose: 'Sensor nodes', total: 3000, category: ComponentCategory.ELECTRONIC_ACTIVE },
        ],
      },
      responsiblePersons: { create: [{ userId: user1.id }, { userId: manager1.id }] },
    },
  });

  // IND-002: tech-approved by admin1, awaits CEO (>20k)
  await prisma.indent.create({
    data: {
      serialNo: nextIndentNo(),
      projectId: projHardware.id,
      emergency: false,
      grandTotal: 30000,
      currency: 'INR',
      status: IndentStatus.PENDING,
      departmentId: electronic.id,
      createdById: admin1.id,
      techApprovalStatus: ApprovalStatus.APPROVED,
      techApprovedById: admin1.id,
      techApprovedAt: new Date(),
      currentHolder: 'CEO',
      holderSince: new Date(),
      items: { create: [
        { name: 'Multimeter Fluke 117', description: 'Replacement for damaged units', partNumber: 'FLUKE-117', qty: 2, unit: 'PCS', unitAmount: 15000, currency: 'INR', url: 'https://www.fluke.com/en-in/product/electrical-testing/digital-multimeters/fluke-117', purpose: 'Bench measurement', total: 30000, category: ComponentCategory.ELECTRONICS_TOOLS },
      ] },
      responsiblePersons: { create: [{ userId: admin1.id }] },
    },
  });

  // IND-003: tech + CEO approved, finance pending
  // IND-003: tech + CEO approved → handed to Procurement for quotation.
  await prisma.indent.create({
    data: {
      serialNo: nextIndentNo(),
      projectId: projCampus.id,
      emergency: false,
      grandTotal: 7500,
      currency: 'INR',
      status: IndentStatus.QUOTATION_IN_PROGRESS,
      departmentId: electronic.id,
      createdById: manager1.id,
      techApprovalStatus: ApprovalStatus.APPROVED,
      techApprovedById: admin1.id,
      techApprovedAt: daysFromNow(-2),
      ceoApprovalStatus: ApprovalStatus.APPROVED,
      ceoApprovedById: superAdmin.id,
      ceoApprovedAt: daysFromNow(-1),
      approvedById: superAdmin.id,
      approvedAt: daysFromNow(-1),
      currentHolder: 'Procurement Team',
      holderSince: daysFromNow(-1),
      items: { create: [
        { name: 'Soldering Iron 60W', description: 'Hakko-clone', partNumber: 'SI-60W', qty: 3, unit: 'PCS', unitAmount: 2500, currency: 'INR', url: 'https://www.techmart.in/soldering-iron', purpose: 'Replace failing units', total: 7500, category: ComponentCategory.ELECTRONICS_TOOLS },
      ] },
      responsiblePersons: { create: [{ userId: manager1.id }, { userId: user1.id }] },
    },
  });

  // IND-004: vendor finalized → AWAITING_PAYMENT, ready for Finance to mark as paid.
  await prisma.indent.create({
    data: {
      serialNo: nextIndentNo(),
      projectId: projHardware.id,
      emergency: false,
      grandTotal: 14000,
      currency: 'INR',
      status: IndentStatus.AWAITING_PAYMENT,
      departmentId: electronic.id,
      createdById: user1.id,
      techApprovalStatus: ApprovalStatus.APPROVED,
      techApprovedById: admin1.id,
      techApprovedAt: daysFromNow(-5),
      ceoApprovalStatus: ApprovalStatus.APPROVED,
      ceoApprovedById: superAdmin.id,
      ceoApprovedAt: daysFromNow(-4),
      approvedById: superAdmin.id,
      approvedAt: daysFromNow(-3),
      currentHolder: 'Finance Team',
      holderSince: daysFromNow(-3),
      vendorName: 'Robu.in',
      vendorContact: '+91-9876543210',
      items: { create: [
        { name: 'Breadboard 830-point', description: 'Standard 830 tie-point', partNumber: 'BB-830', qty: 10, unit: 'PCS', unitAmount: 200, currency: 'INR', url: 'https://robu.in/breadboard', purpose: 'Course inventory', total: 2000, category: ComponentCategory.ELECTRONICS_GENERAL_ACCESSORIES },
        { name: 'Jumper Wires M-M (40)', description: '40-pin male-to-male', partNumber: 'JMP-MM-40', qty: 30, unit: 'PKT', unitAmount: 400, currency: 'INR', url: 'https://robu.in/jumper', purpose: 'Course inventory', total: 12000, category: ComponentCategory.ELECTRONICS_GENERAL_ACCESSORIES },
      ] },
      responsiblePersons: { create: [{ userId: user1.id }] },
    },
  });

  // IND-005: EMERGENCY flag set — still pending Tech approval, but shown as priority.
  await prisma.indent.create({
    data: {
      serialNo: nextIndentNo(),
      projectId: projIoT.id,
      emergency: true,
      emergencyReason: 'Live client demo tomorrow morning — original cable broke during setup tonight.',
      grandTotal: 800,
      currency: 'INR',
      status: IndentStatus.PENDING,
      departmentId: webApp.id,
      createdById: user2.id,
      // ELECTRONICS_GENERAL_ACCESSORIES doesn't need tech approval by default, so it auto-pre-approves;
      // but we want this row to demonstrate the "emergency + pending" state, so override tech to PENDING.
      techApprovalStatus: ApprovalStatus.PENDING,
      ceoApprovalStatus: ApprovalStatus.APPROVED,
      currentHolder: 'Department Admin',
      holderSince: daysFromNow(0),
      items: { create: [
        { name: 'USB Cable Type-C 1m', description: 'Urgent demo cable', partNumber: 'USB-C-1M', qty: 2, unit: 'PCS', unitAmount: 400, currency: 'INR', url: 'https://example.com/usbc', purpose: 'Client demo tomorrow', total: 800, category: ComponentCategory.ELECTRONICS_TOOLS },
      ] },
      responsiblePersons: { create: [{ userId: user2.id }] },
    },
  });

  // IND-006: ORDERED — vendor allocated, expecting delivery in 5 days
  const ind6 = await prisma.indent.create({
    data: {
      serialNo: nextIndentNo(),
      projectId: projCampus.id,
      emergency: false,
      grandTotal: 18000,
      currency: 'INR',
      status: IndentStatus.ORDERED,
      departmentId: electronic.id,
      createdById: admin1.id,
      techApprovalStatus: ApprovalStatus.APPROVED, techApprovedById: admin1.id, techApprovedAt: daysFromNow(-10),
      ceoApprovalStatus: ApprovalStatus.APPROVED,  ceoApprovedById: superAdmin.id, ceoApprovedAt: daysFromNow(-9),
      approvedById: superAdmin.id, approvedAt: daysFromNow(-8),
      currentHolder: 'Vendor: Mouser',
      holderSince: daysFromNow(-2),
      vendorName: 'Mouser Electronics',
      vendorContact: '+1-800-346-6873',
      expectedDeliveryDate: daysFromNow(5),
      items: { create: [
        { name: 'STM32F407 Discovery Kit', description: 'Dev board for course', partNumber: 'STM32F4DISCOVERY', qty: 6, unit: 'PCS', unitAmount: 3000, currency: 'INR', url: 'https://mouser.com/stm32f4disc', purpose: 'Embedded course kits', total: 18000, category: ComponentCategory.ELECTRONIC_ACTIVE },
      ] },
      responsiblePersons: { create: [{ userId: admin1.id }, { userId: manager1.id }] },
    },
  });
  await prisma.vendorAllocation.create({
    data: { indentId: ind6.id, indentItemId: (await prisma.indentItem.findFirst({ where: { indentId: ind6.id } }))!.id, vendorName: 'Mouser Electronics', vendorContact: '+1-800-346-6873', allocatedQty: 6, unitPrice: 3000, total: 18000 },
  });

  // IND-007: RECEIVED — already in the lab (stock already reflected in seed)
  await prisma.indent.create({
    data: {
      serialNo: nextIndentNo(),
      projectId: projHardware.id,
      emergency: false,
      grandTotal: 5000,
      currency: 'INR',
      status: IndentStatus.RECEIVED,
      departmentId: electronic.id,
      createdById: manager1.id,
      techApprovalStatus: ApprovalStatus.APPROVED, techApprovedById: admin1.id, techApprovedAt: daysFromNow(-20),
      ceoApprovalStatus: ApprovalStatus.APPROVED,  ceoApprovedById: superAdmin.id, ceoApprovedAt: daysFromNow(-19),
      approvedById: superAdmin.id, approvedAt: daysFromNow(-18),
      currentHolder: 'Inventory',
      holderSince: daysFromNow(-3),
      vendorName: 'SilverLine Components',
      expectedDeliveryDate: daysFromNow(-3),
      actualDeliveryDate: daysFromNow(-3),
      items: { create: [
        { name: 'Capacitor 100nF 50V', description: 'Bulk pack 1000s', partNumber: 'CAP-100NF', qty: 1, unit: 'PKT', unitAmount: 5000, currency: 'INR', url: 'https://silverline.in/cap-100nf', purpose: 'General stock', total: 5000, category: ComponentCategory.ELECTRONIC_PASSIVE },
      ] },
      responsiblePersons: { create: [{ userId: manager1.id }] },
    },
  });

  // IND-008: REJECTED by tech — demonstrates rejection path
  await prisma.indent.create({
    data: {
      serialNo: nextIndentNo(),
      projectId: projIoT.id,
      emergency: false,
      grandTotal: 50000,
      currency: 'INR',
      status: IndentStatus.REJECTED,
      departmentId: electronic.id,
      createdById: user1.id,
      techApprovalStatus: ApprovalStatus.REJECTED,
      techApprovedById: admin1.id,
      techApprovedAt: daysFromNow(-1),
      techRejectionReason: 'Out of project scope — defer to next quarter budget.',
      cancellationReason: 'Out of project scope — defer to next quarter budget.',
      currentHolder: 'Closed',
      items: { create: [
        { name: 'Premium Tablet for Demo Booth', description: 'Not budgeted', partNumber: 'TAB-PREMIUM', qty: 2, unit: 'PCS', unitAmount: 25000, currency: 'INR', url: 'https://example.com/tablet', purpose: 'Demo booth display', total: 50000, category: ComponentCategory.ELECTRONIC_ACTIVE },
      ] },
      responsiblePersons: { create: [{ userId: user1.id }] },
    },
  });
  console.log(`  ✓ 8 indents (every approval stage + ORDERED, RECEIVED, REJECTED)`);

  // --- Status-log entries so the Track timeline isn't empty for seeded indents ---
  // Every indent gets a CREATED entry; ones that progressed get the intermediate steps too.
  // This makes the "Track" modal a useful demo surface out of the box.
  const allIndents = await prisma.indent.findMany({ select: { id: true, serialNo: true, status: true, createdAt: true } });
  const bySerial = Object.fromEntries(allIndents.map(i => [i.serialNo, i]));
  const log = (serial: string, opts: { fromStatus: IndentStatus | null; toStatus: IndentStatus; changedById: string; notes: string; daysAgo: number }) => ({
    indentId: bySerial[serial]?.id,
    fromStatus: opts.fromStatus,
    toStatus: opts.toStatus,
    changedById: opts.changedById,
    notes: opts.notes,
    createdAt: daysFromNow(opts.daysAgo),
  });
  const logsData = [
    // IND-001: PENDING (just created)
    log('IND-001', { fromStatus: null, toStatus: 'PENDING', changedById: user1.id, notes: 'Indent raised', daysAgo: 0 }),
    // IND-002: tech-approved, awaiting CEO
    log('IND-002', { fromStatus: null, toStatus: 'PENDING', changedById: admin1.id, notes: 'Indent raised', daysAgo: -1 }),
    log('IND-002', { fromStatus: 'PENDING', toStatus: 'PENDING', changedById: admin1.id, notes: 'Tech approval granted — awaiting CEO sign-off (>₹20,000)', daysAgo: 0 }),
    // IND-003: tech + CEO done, with Procurement
    log('IND-003', { fromStatus: null, toStatus: 'PENDING', changedById: manager1.id, notes: 'Indent raised', daysAgo: -3 }),
    log('IND-003', { fromStatus: 'PENDING', toStatus: 'QUOTATION_IN_PROGRESS', changedById: superAdmin.id, notes: 'Approved — handed to Procurement for quotation', daysAgo: -1 }),
    // IND-004: AWAITING_PAYMENT
    log('IND-004', { fromStatus: null, toStatus: 'PENDING', changedById: user1.id, notes: 'Indent raised', daysAgo: -6 }),
    log('IND-004', { fromStatus: 'PENDING', toStatus: 'QUOTATION_IN_PROGRESS', changedById: superAdmin.id, notes: 'Approved — handed to Procurement', daysAgo: -4 }),
    log('IND-004', { fromStatus: 'QUOTATION_IN_PROGRESS', toStatus: 'AWAITING_PAYMENT', changedById: superAdmin.id, notes: 'Vendor finalised (Robu.in) — sent to Finance', daysAgo: -3 }),
    // IND-005: emergency, PENDING
    log('IND-005', { fromStatus: null, toStatus: 'PENDING', changedById: user2.id, notes: 'Emergency indent raised — live client demo tomorrow', daysAgo: 0 }),
    // IND-006: ORDERED
    log('IND-006', { fromStatus: null, toStatus: 'PENDING', changedById: admin1.id, notes: 'Indent raised', daysAgo: -11 }),
    log('IND-006', { fromStatus: 'PENDING', toStatus: 'QUOTATION_IN_PROGRESS', changedById: superAdmin.id, notes: 'Approved — Procurement working on quotes', daysAgo: -8 }),
    log('IND-006', { fromStatus: 'QUOTATION_IN_PROGRESS', toStatus: 'ORDERED', changedById: superAdmin.id, notes: 'Order placed with Mouser Electronics', daysAgo: -2 }),
    // IND-007: full lifecycle to RECEIVED
    log('IND-007', { fromStatus: null, toStatus: 'PENDING', changedById: manager1.id, notes: 'Indent raised', daysAgo: -21 }),
    log('IND-007', { fromStatus: 'PENDING', toStatus: 'QUOTATION_IN_PROGRESS', changedById: superAdmin.id, notes: 'Approved — Procurement working on quotes', daysAgo: -18 }),
    log('IND-007', { fromStatus: 'QUOTATION_IN_PROGRESS', toStatus: 'ORDERED', changedById: superAdmin.id, notes: 'Order placed with SilverLine Components', daysAgo: -10 }),
    log('IND-007', { fromStatus: 'ORDERED', toStatus: 'IN_TRANSIT', changedById: superAdmin.id, notes: 'Vendor shipped', daysAgo: -5 }),
    log('IND-007', { fromStatus: 'IN_TRANSIT', toStatus: 'RECEIVED', changedById: admin1.id, notes: 'Received in Inventory — stock updated', daysAgo: -3 }),
    // IND-008: rejected (reason included in the timeline entry just like the live flow does)
    log('IND-008', { fromStatus: null, toStatus: 'PENDING', changedById: user1.id, notes: 'Indent raised', daysAgo: -2 }),
    log('IND-008', { fromStatus: 'PENDING', toStatus: 'REJECTED', changedById: admin1.id, notes: 'Out of project scope — defer to next quarter budget.', daysAgo: -1 }),
  ].filter(l => l.indentId); // skip entries for indents that didn't seed
  await prisma.indentStatusLog.createMany({ data: logsData });
  console.log(`  ✓ ${logsData.length} indent status-log entries (for Track timelines)`);

  // --- Component Requests (range of states) ---
  let reqSeq = 1;
  const nextReqNo = () => `REQ-${String(reqSeq++).padStart(3, '0')}`;

  // REQ-001: PENDING — user1 needs Resistors for IoT
  await prisma.componentRequest.create({
    data: {
      serialNo: nextReqNo(),
      inventoryItemId: itemByName('Resistor 10kΩ 1%').id,
      qtyRequested: 20,
      projectId: projIoT.id,
      nature: Nature.PERMANENT,
      durationValue: 0,
      durationUnit: DurationUnit.DAYS,
      status: RequestStatus.PENDING,
      departmentId: electronic.id,
      createdById: user1.id,
      responsiblePersons: { create: [{ userId: user1.id }] },
    },
  });

  // REQ-002: APPROVED, ready to issue
  await prisma.componentRequest.create({
    data: {
      serialNo: nextReqNo(),
      inventoryItemId: itemByName('Arduino Uno R3').id,
      qtyRequested: 2,
      projectId: projIoT.id,
      nature: Nature.TEMPORARY,
      durationValue: 14,
      durationUnit: DurationUnit.DAYS,
      status: RequestStatus.APPROVED,
      departmentId: electronic.id,
      createdById: user1.id,
      approvedById: manager1.id,
      approvedAt: daysFromNow(-1),
      dueDate: daysFromNow(13),
      responsiblePersons: { create: [{ userId: user1.id }] },
    },
  });

  // REQ-003: IN_USE — user has Breadboard, 10 days remaining
  await prisma.componentRequest.create({
    data: {
      serialNo: nextReqNo(),
      inventoryItemId: itemByName('Breadboard 830-point').id,
      qtyRequested: 1,
      qtyIssued: 1,
      projectId: projCampus.id,
      nature: Nature.TEMPORARY,
      durationValue: 21,
      durationUnit: DurationUnit.DAYS,
      status: RequestStatus.IN_USE,
      departmentId: electronic.id,
      createdById: user1.id,
      approvedById: manager1.id,
      approvedAt: daysFromNow(-12),
      issuedAt: daysFromNow(-11),
      issuedConfirmedAt: daysFromNow(-11),
      dueDate: daysFromNow(10),
      disposition: 'IN_USE' as any,
      responsiblePersons: { create: [{ userId: user1.id }] },
    },
  });

  // REQ-004: OVERDUE — Multimeter dueDate 3 days ago
  await prisma.componentRequest.create({
    data: {
      serialNo: nextReqNo(),
      inventoryItemId: itemByName('Multimeter Fluke 117').id,
      qtyRequested: 1,
      qtyIssued: 1,
      projectId: projHardware.id,
      nature: Nature.TEMPORARY,
      durationValue: 7,
      durationUnit: DurationUnit.DAYS,
      status: RequestStatus.OVERDUE,
      departmentId: electronic.id,
      createdById: user2.id,
      approvedById: admin2.id,
      approvedAt: daysFromNow(-10),
      issuedAt: daysFromNow(-10),
      issuedConfirmedAt: daysFromNow(-10),
      dueDate: daysFromNow(-3),
      disposition: 'IN_USE' as any,
      responsiblePersons: { create: [{ userId: user2.id }] },
    },
  });

  // REQ-005: RETURN_REQUESTED — manager initiated return of Soldering Iron
  await prisma.componentRequest.create({
    data: {
      serialNo: nextReqNo(),
      inventoryItemId: itemByName('Soldering Iron 60W').id,
      qtyRequested: 1,
      qtyIssued: 1,
      projectId: projCampus.id,
      nature: Nature.TEMPORARY,
      durationValue: 7,
      durationUnit: DurationUnit.DAYS,
      status: RequestStatus.RETURN_REQUESTED,
      departmentId: electronic.id,
      createdById: manager1.id,
      approvedById: admin1.id,
      approvedAt: daysFromNow(-8),
      issuedAt: daysFromNow(-7),
      issuedConfirmedAt: daysFromNow(-7),
      dueDate: daysFromNow(0),
      responsiblePersons: { create: [{ userId: manager1.id }] },
    },
  });

  // REQ-006: RETURNED — clean closed loop
  await prisma.componentRequest.create({
    data: {
      serialNo: nextReqNo(),
      inventoryItemId: itemByName('Jumper Wires M-M (40)').id,
      qtyRequested: 2,
      qtyIssued: 2,
      projectId: projIoT.id,
      nature: Nature.TEMPORARY,
      durationValue: 5,
      durationUnit: DurationUnit.DAYS,
      status: RequestStatus.RETURNED,
      departmentId: electronic.id,
      createdById: user1.id,
      approvedById: manager1.id,
      approvedAt: daysFromNow(-15),
      issuedAt: daysFromNow(-14),
      issuedConfirmedAt: daysFromNow(-14),
      dueDate: daysFromNow(-9),
      returnedAt: daysFromNow(-9),
      disposition: 'RETURNED_GOOD' as any,
      responsiblePersons: { create: [{ userId: user1.id }] },
    },
  });
  console.log(`  ✓ 6 component requests (PENDING, APPROVED, IN_USE, OVERDUE, RETURN_REQUESTED, RETURNED)`);

  // --- Notifications (seed a handful so the page isn't empty before the first cron run) ---
  await prisma.notification.createMany({
    data: [
      { userId: admin1.id,        type: NotificationType.APPROVAL, title: 'Indent awaiting your approval', message: 'IND-001 raised by User One requires Tech approval.', relatedEntityType: 'INDENT' },
      { userId: superAdmin.id,    type: NotificationType.APPROVAL, title: 'Indent awaiting CEO approval', message: 'IND-002 (₹30,000) is pending CEO sign-off.', relatedEntityType: 'INDENT' },
      { userId: financeUsr.id,    type: NotificationType.WARNING,  title: 'Indent awaiting payment',          message: 'IND-004 (₹14,000) is in AWAITING_PAYMENT — vendor finalized, please mark as paid with transaction ID.', relatedEntityType: 'INDENT' },
      { userId: admin2.id,        type: NotificationType.WARNING,  title: 'Emergency indent waiting for approval', message: 'IND-005 marked EMERGENCY by user2 — please review ahead of queue.', relatedEntityType: 'INDENT' },
      { userId: user2.id,         type: NotificationType.OVERDUE,  title: 'Component overdue', message: 'REQ-004 (Multimeter Fluke 117) was due 3 days ago.', relatedEntityType: 'REQUEST' },
      { userId: inventoryUsr.id,  type: NotificationType.INFO,     title: 'Return requested', message: 'REQ-005 (Soldering Iron) initiated for return — please confirm pickup.', relatedEntityType: 'REQUEST' },
      { userId: admin1.id,        type: NotificationType.WARNING,  title: 'Low stock alert', message: 'Arduino Uno R3 stock is low (8 left).', relatedEntityType: 'INVENTORY' },
      { userId: procurementUsr.id, type: NotificationType.INFO,    title: 'New indent ready for procurement', message: 'IND-004 fully approved and routed to Procurement.', relatedEntityType: 'INDENT' },
    ],
  });
  console.log(`  ✓ 8 notifications`);

  // --- Conversations & messages (Connect page shouldn't be empty) ---
  const dmU1Admin1 = await prisma.conversation.create({
    data: {
      type: ConversationType.DIRECT,
      creatorId: user1.id,
      members: { create: [{ userId: user1.id }, { userId: admin1.id }] },
      lastMessage: 'Thanks, raising the indent now.',
    },
  });
  await prisma.message.createMany({
    data: [
      { conversationId: dmU1Admin1.id, senderId: admin1.id, text: 'Heads up — RPi 4 is out of stock. Please raise an indent.' },
      { conversationId: dmU1Admin1.id, senderId: user1.id,  text: 'Thanks, raising the indent now.' },
    ],
  });

  const group = await prisma.conversation.create({
    data: {
      type: ConversationType.GROUP,
      name: 'Lab Coordination',
      description: 'Daily ops between admins, managers and inventory.',
      creatorId: admin1.id,
      members: { create: [
        { userId: admin1.id, role: 'ADMIN' },
        { userId: manager1.id },
        { userId: inventoryUsr.id },
        { userId: procurementUsr.id },
      ] },
      lastMessage: 'IND-006 is now ORDERED with Mouser.',
    },
  });
  await prisma.message.createMany({
    data: [
      { conversationId: group.id, senderId: admin1.id,       text: 'Reminder: Lab Hardware Upgrade indents go through me first.' },
      { conversationId: group.id, senderId: procurementUsr.id, text: 'IND-006 is now ORDERED with Mouser.' },
    ],
  });
  console.log(`  ✓ 2 conversations + 4 messages`);

  console.log('\n✓ Seed completed.\n');
  console.log('Login credentials (all use password "password123"):');
  console.log('  - superadmin@example.com   (SUPER_ADMIN)');
  console.log('  - admin1@example.com       (ADMIN — Electronic dept)');
  console.log('  - admin2@example.com       (ADMIN — Software + Web App + Mobile App)');
  console.log('  - manager1@example.com     (MANAGER — Electronic)');
  console.log('  - manager2@example.com     (MANAGER — Software)');
  console.log('  - user1@example.com        (USER — Electronic, managed by manager1)');
  console.log('  - user2@example.com        (USER — Web App, managed by manager2)');
  console.log('  - user3@example.com        (USER — Mobile App, managed by manager2)');
  console.log('  - lab@example.com          (LAB — global view)');
  console.log('  - procurement@example.com  (PROCUREMENT)');
  console.log('  - inventory_admin@example.com (INVENTORY)');
  console.log('  - finance@example.com      (FINANCE)');
  console.log('  - associate.finance@example.com (ASSOCIATE_FINANCE — read-only assistant)');
  console.log('\nVault master password: vault123');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
