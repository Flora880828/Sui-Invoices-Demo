module sui_invoices::invoices {

    
    use std::{option, string, vector};
    use sui::object::{Self as object, UID, ID};
    use sui::tx_context::{Self as tx_context, TxContext};
    use sui::event;
    use sui::transfer;
    use sui::coin::{Self as coin, Coin};
    use sui::sui::SUI;
    use sui::clock::{Self as clock, Clock};




    // ─────────────────────────
    // Errors
    const E_WRONG_STATUS: u64 = 1;
    const E_NOT_ISSUER: u64 = 2;
    const E_INSUFFICIENT_PAYMENT: u64 = 3;
    const E_NOT_BUYER: u64 = 4;
    const E_ALREADY_ANCHORED: u64 = 5;

    // ─────────────────────────
    // Status codes
    const STATUS_ISSUED: u8   = 0;
    const STATUS_ACCEPTED: u8 = 1;
    const STATUS_PAID: u8     = 2;
    const STATUS_VOIDED: u8   = 3;
    const STATUS_ARCHIVED: u8 = 4;





    // 每位賣家的 Registry（目前只做授權，不做去重）
    struct Registry has key, store {
        id: UID,
        owner: address,
    }

    struct Invoice has key, store {
        id: UID,
        issuer: address,
        buyer: option::Option<address>,

        external_id: string::String,      // 由賣方自訂：如 "INV-2025-0001"
        amount_mist: u64,                 // MVP 先公開
        currency: string::String,         // e.g. "SUI"
        due_date_ms: u64,                 // 毫秒

        canonical_hash: vector<u8>,           // 規範化 JSON 的指紋
        account_commitment: vector<u8>,       // 私密綁定的承諾（加鹽雜湊）
        walrus_blob_id: option::Option<string::String>, // 文件放 Walrus 才會填

        // Seal 相關中繼資料（供前端/SDK 驗證與解密使用）
        seal_package_id: vector<u8>,        // Seal policy 所在 package id（bytes）
        seal_id: vector<u8>,                // 此發票對應的 Seal object id（32 bytes 建議）
        key_servers: vector<ID>,            // 參與的 key server object IDs

        zk_verified: bool,                    // Seal 驗證通過與否（簡化）
        zk_circuit_id: option::Option<u64>,   // 使用的電路 id（可選）
        proof_digest: option::Option<vector<u8>>, // 證明摘要（可選）

        status: u8,
    }

    struct Receipt has key, store {
        id: UID,
        invoice_id: ID,
        amount_mist: u64,
        paid_at_ms: u64,
        walrus_blob_id: option::Option<string::String>,
        verified: bool,
    }

    // 事件（emit 需要 copy + drop）
    struct InvoiceCreated  has copy, drop, store { invoice_id: ID, issuer: address, amount_mist: u64 }
    struct InvoiceAccepted has copy, drop, store { invoice_id: ID, buyer: address }
    struct InvoicePaid     has copy, drop, store { invoice_id: ID, buyer: address, payer: address, amount_mist: u64, paid_at_ms: u64 }
    struct InvoiceVoided   has copy, drop, store { invoice_id: ID }
    struct InvoiceArchived has copy, drop, store { invoice_id: ID }
    struct FileAnchored has copy, drop, store { invoice_id: ID, walrus_blob_id: string::String }


    // -------- Read-only getters (穩定外部介面) --------
    public fun registry_owner(reg: &Registry): address { reg.owner }

    public fun invoice_issuer(inv: &Invoice): address { inv.issuer }
    public fun invoice_buyer(inv: &Invoice): option::Option<address> { inv.buyer }
    public fun invoice_amount(inv: &Invoice): u64 { inv.amount_mist }
    public fun invoice_status(inv: &Invoice): u8 { inv.status }
    public fun invoice_external_id(inv: &Invoice): &string::String { &inv.external_id }
    public fun invoice_currency(inv: &Invoice): &string::String { &inv.currency }
    public fun invoice_walrus_blob_id(inv: &Invoice): &option::Option<string::String> { &inv.walrus_blob_id }
    public fun invoice_seal_package_id(inv: &Invoice): &vector<u8> { &inv.seal_package_id }
    public fun invoice_seal_id(inv: &Invoice): &vector<u8> { &inv.seal_id }
    public fun invoice_key_servers(inv: &Invoice): &vector<ID> { &inv.key_servers }

    // 測試/前端可用的狀態常數導出（回傳函式，不改你既有常數）
    public fun status_issued(): u8   { STATUS_ISSUED }
    public fun status_accepted(): u8 { STATUS_ACCEPTED }
    public fun status_paid(): u8     { STATUS_PAID }
    public fun status_voided(): u8   { STATUS_VOIDED }
    public fun status_archived(): u8 { STATUS_ARCHIVED }

    public fun set_walrus_blob_entry(
        inv: &mut Invoice,
        walrus_blob_id: string::String,
        ctx: &mut TxContext
    ) {
        // pass the same value for store & event to avoid clone in legacy edition
        set_walrus_blob(inv, walrus_blob_id, walrus_blob_id, ctx);
    }


    // ─────────────────────────
    // Helpers

    // 改成吃 &mut，避免借用轉型麻煩
    fun only_issuer(inv: &Invoice, ctx: &TxContext) {
    assert!(tx_context::sender(ctx) == inv.issuer, E_NOT_ISSUER);
    }      

    // 從 Invoice 得到它的 ID（避免 & 借用問題）
    public fun invoice_id(inv: &Invoice): ID {
        object::uid_to_inner(&inv.id)
    }  

    #[test_only]
    public fun new_registry(ctx: &mut TxContext): Registry {
        Registry { id: object::new(ctx), owner: tx_context::sender(ctx) }
    }
    
    // ─────────────────────────
    // Entry functions



    // 只有 registry 擁有者可以開立發票
    fun assert_owner(reg: &Registry, ctx: &TxContext) {
    assert!(reg.owner == tx_context::sender(ctx), E_NOT_ISSUER);
    }

    // 參數跟 Invoice 結構完全對齊
    public fun create_invoice(
        reg: &Registry,

        external_id: string::String,
        amount_mist: u64,
        currency: string::String,
        due_date_ms: u64,

        canonical_hash: vector<u8>,
        account_commitment: vector<u8>,
        walrus_blob_id: option::Option<string::String>,

        seal_package_id: vector<u8>,
        seal_id: vector<u8>,
        key_servers: vector<ID>,

        zk_verified: bool,
        zk_circuit_id: option::Option<u64>,
        proof_digest: option::Option<vector<u8>>,

        buyer: option::Option<address>,

        ctx: &mut TxContext
    ): Invoice {
    assert_owner(reg, ctx);

    let inv = Invoice {
        id: object::new(ctx),
        issuer: reg.owner,
        buyer,

        external_id,
        amount_mist,
        currency,
        due_date_ms,

        canonical_hash,
        account_commitment,
        walrus_blob_id,

        seal_package_id,
        seal_id,
        key_servers,

        zk_verified,
        zk_circuit_id,
        proof_digest,

        status: STATUS_ISSUED,
    };

        event::emit(InvoiceCreated {
            invoice_id: invoice_id(&inv),
            issuer: reg.owner,
            amount_mist: inv.amount_mist,
        });
    
        inv
}

// （選擇性）給單元測試的精簡版
    public fun create_invoice_simple(
        reg: &Registry,
        external_id: string::String,
        amount_mist: u64,
        currency: string::String,
        due_date_ms: u64,
        ctx: &mut TxContext
    ): Invoice {
        create_invoice(
         reg,
         external_id,
         amount_mist,
         currency,
         due_date_ms,
         vector::empty<u8>(),
         vector::empty<u8>(),
         option::none<string::String>(),
         vector::empty<u8>(),            // seal_package_id (default empty)
         vector::empty<u8>(),            // seal_id (default empty)
         vector::empty<ID>(),            // key_servers (default empty)
         false,
         option::none<u64>(),
         option::none<vector<u8>>(),
         option::none<address>(),
         ctx
        )
    }
     

    // 買家接受帳單（寫入 buyer，狀態改為 Accepted）
    public fun accept_invoice(inv: &mut Invoice, ctx: &mut TxContext) {
        assert!(inv.status == STATUS_ISSUED, E_WRONG_STATUS);
        let sender = tx_context::sender(ctx);
        inv.buyer = option::some(sender);
        inv.status = STATUS_ACCEPTED;
        event::emit(InvoiceAccepted { invoice_id: invoice_id(inv), buyer: sender });
    }

    // 付款：一次性結清、平台抽成、Mint 收據 NFT
    // fee_bps = 平台抽成 (萬分比)。例如 100 = 1%
    public fun pay_invoice(
        inv: &mut Invoice,
        payment: Coin<SUI>,
        clk: &Clock,
        ctx: &mut TxContext
    ): (Receipt, Coin<SUI>) {
        let sender = tx_context::sender(ctx);

        // 防重複支付
        assert!(inv.status != STATUS_PAID, E_WRONG_STATUS);

        // 若已指定 buyer，須為該地址；若尚未指定，支付者將成為 buyer
        if (option::is_some(&inv.buyer)) {
            assert!(*option::borrow(&inv.buyer) == sender, E_NOT_BUYER);
        };

        // 確認金額足夠；拆出應付金額，找零退回付款者
        let total = coin::value(&payment);
        assert!(total >= inv.amount_mist, E_INSUFFICIENT_PAYMENT);
        let pay = payment;
        let to_issuer = coin::split(&mut pay, inv.amount_mist, ctx);
        // 退回剩餘金額（若為 0，照樣轉回一顆 0-coin 也安全）
        // change coin returned to caller
        // transfer::public_transfer(pay, sender);
        // 轉付應付金額給開立者
        transfer::public_transfer(to_issuer, inv.issuer);

        // 更新狀態 + 事件
        inv.status = STATUS_PAID;

        // 記錄時間戳
        let paid_ms = clock::timestamp_ms(clk);

        // 若先前未指定 buyer，支付者即成為 buyer
        if (!option::is_some(&inv.buyer)) {
            inv.buyer = option::some(sender);
        };

        event::emit(InvoicePaid {
            invoice_id: invoice_id(inv),
            buyer: *option::borrow(&inv.buyer),
            payer: sender,
            amount_mist: inv.amount_mist,
            paid_at_ms: paid_ms,
        });
        // 新增：mint 收據並回傳給呼叫端（具可組合性）
        let receipt = Receipt {
            id: object::new(ctx),
            invoice_id: invoice_id(inv),
            amount_mist: inv.amount_mist,
            paid_at_ms: paid_ms, // 之後可改為從 Clock 讀取
            // NOTE: to avoid cloning from Invoice (legacy edition), we default to none here;
            // frontends can read the walrus id from the Invoice, and we may add a richer mint path later.
            walrus_blob_id: option::none<string::String>(),
            verified: inv.zk_verified,
        };
        (receipt, pay)
    }

    // 未付款前可作廢（只有賣家）
    public fun void_invoice(inv: &mut Invoice, ctx: &mut TxContext) {
        only_issuer(inv, ctx);
        assert!(inv.status == STATUS_ISSUED || inv.status == STATUS_ACCEPTED, E_WRONG_STATUS);
        inv.status = STATUS_VOIDED;
        event::emit(InvoiceVoided { invoice_id: invoice_id(inv) });
    }

    // 已付款或已作廢後，可封存（降低前端預設曝光）
    public fun archive_invoice(inv: &mut Invoice, ctx: &mut TxContext) {
        only_issuer(inv, ctx);
        assert!(inv.status == STATUS_PAID || inv.status == STATUS_VOIDED, E_WRONG_STATUS);
        inv.status = STATUS_ARCHIVED;
        event::emit(InvoiceArchived { invoice_id: invoice_id(inv) });
    }


    // ─────────────────────────
    // Entry wrappers for on-chain calls (TS / frontends)

    // Create a Registry for the sender and RETURN it (no transfer).
    public fun new_registry_entry(ctx: &mut TxContext): Registry {
        let reg = Registry { id: object::new(ctx), owner: tx_context::sender(ctx) };
        reg
    }

    #[allow(lint(self_transfer))]
    // Create a Registry and TRANSFER it to sender (CLI-friendly).
    public fun new_registry_entry_xfer(ctx: &mut TxContext) {
        let sender = tx_context::sender(ctx);
        let reg = new_registry_entry(ctx);
        transfer::public_transfer(reg, sender);
    }

    // Create an Invoice (simple form) and RETURN it (no transfer).
    public fun create_invoice_simple_entry(
        reg: &Registry,
        external_id: string::String,
        amount_mist: u64,
        currency: string::String,
        due_date_ms: u64,
        ctx: &mut TxContext
    ): Invoice {
        let inv = create_invoice_simple(
            reg,
            external_id,
            amount_mist,
            currency,
            due_date_ms,
            ctx,
        );
        inv
    }

    #[allow(lint(self_transfer))]
    // Create an Invoice (simple) and TRANSFER it to sender (CLI-friendly).
    public fun create_invoice_simple_entry_xfer(
        reg: &Registry,
        external_id: string::String,
        amount_mist: u64,
        currency: string::String,
        due_date_ms: u64,
        ctx: &mut TxContext
    ) {
        let sender = tx_context::sender(ctx);
        let inv = create_invoice_simple_entry(
            reg,
            external_id,
            amount_mist,
            currency,
            due_date_ms,
            ctx,
        );
        transfer::public_transfer(inv, sender);
    }

    // Set (anchor) the Walrus blob id for an invoice; issuer only; can be set once.
    // Two-string form avoids cloning in legacy edition: one stored on the object, one emitted in the event.
    public fun set_walrus_blob(inv: &mut Invoice, walrus_blob_id_store: string::String, walrus_blob_id_event: string::String, ctx: &mut TxContext) {
        only_issuer(inv, ctx);
        assert!(option::is_none(&inv.walrus_blob_id), E_ALREADY_ANCHORED);
        inv.walrus_blob_id = option::some(walrus_blob_id_store);
        event::emit(FileAnchored { invoice_id: invoice_id(inv), walrus_blob_id: walrus_blob_id_event });
    }   

    /// Set Seal metadata for an invoice (issuer only). Can be set once; use empty defaults if unknown.
    public fun set_seal_meta_entry(
        inv: &mut Invoice,
        seal_package_id: vector<u8>,
        seal_id: vector<u8>,
        key_servers: vector<ID>,
        ctx: &mut TxContext
    ) {
        only_issuer(inv, ctx);
        // Ensure can set only once (both ids empty and no servers)
        assert!(
            vector::is_empty(&inv.seal_package_id) &&
            vector::is_empty(&inv.seal_id) &&
            vector::length(&inv.key_servers) == 0,
            E_ALREADY_ANCHORED
        );
        inv.seal_package_id = seal_package_id;
        inv.seal_id = seal_id;
        inv.key_servers = key_servers;
    }

    // Backward-compatible alias
    public fun set_seal_meta(
        inv: &mut Invoice,
        seal_package_id: vector<u8>,
        seal_id: vector<u8>,
        key_servers: vector<ID>,
        ctx: &mut TxContext
    ) {
        set_seal_meta_entry(inv, seal_package_id, seal_id, key_servers, ctx)
    }

    /// Minimal variant: set only seal_package_id & seal_id once (no key_servers).  Issuer only.
    public fun set_seal_meta_entry_simple(
        inv: &mut Invoice,
        seal_package_id: vector<u8>,
        seal_id: vector<u8>,
        ctx: &mut TxContext,
    ) {
        only_issuer(inv, ctx);
        // Allow setting only if not previously set (both ids empty and no key servers)
        assert!(
            vector::is_empty(&inv.seal_package_id) &&
            vector::is_empty(&inv.seal_id) &&
            vector::length(&inv.key_servers) == 0,
            E_ALREADY_ANCHORED
        );
        inv.seal_package_id = seal_package_id;
        inv.seal_id = seal_id;
        // key_servers remains empty
    }

    /// Backward-compatible alias without the `_entry` suffix (no key_servers).
    public fun set_seal_meta_simple(
        inv: &mut Invoice,
        seal_package_id: vector<u8>,
        seal_id: vector<u8>,
        ctx: &mut TxContext,
    ) { set_seal_meta_entry_simple(inv, seal_package_id, seal_id, ctx) }

    // Accept an invoice as the current sender.
    public fun accept_invoice_entry(inv: &mut Invoice, ctx: &mut TxContext) {
        accept_invoice(inv, ctx);
    }

    /// Seal policy approval: allow issuer or buyer to decrypt this invoice.
    /// This function MUST have no side effects; it only aborts on failure.
    public fun seal_approve_invoice(inv: &Invoice, _id: vector<u8>, ctx: &mut TxContext) {
        let sender = tx_context::sender(ctx);
        let ok_issuer = sender == inv.issuer;
        let ok_buyer = option::is_some(&inv.buyer) && *option::borrow(&inv.buyer) == sender;
        assert!(ok_issuer || ok_buyer, E_NOT_BUYER);
        // No return; success if not aborted
    }

    // Pay an invoice with a Coin<SUI>; RETURN (Receipt, change Coin).
    public fun pay_invoice_entry(inv: &mut Invoice, payment: Coin<SUI>, clock: &Clock, ctx: &mut TxContext): (Receipt, Coin<SUI>) {
        pay_invoice(inv, payment, clock, ctx)
    }

    #[allow(lint(self_transfer))]
    // Pay an invoice and TRANSFER (Receipt, change) to sender (CLI-friendly).
    public fun pay_invoice_entry_xfer(inv: &mut Invoice, payment: Coin<SUI>, clock: &Clock, ctx: &mut TxContext) {
        let sender = tx_context::sender(ctx);
        let (receipt, change) = pay_invoice(inv, payment, clock, ctx);
        transfer::public_transfer(receipt, sender);
        transfer::public_transfer(change, sender);
    }

    // Void an invoice (issuer only).
    public fun void_invoice_entry(inv: &mut Invoice, ctx: &mut TxContext) {
        void_invoice(inv, ctx);
    }

    // Archive an invoice (issuer only) once paid or voided.
    public fun archive_invoice_entry(inv: &mut Invoice, ctx: &mut TxContext) {
        archive_invoice(inv, ctx);
    }



    // ---------- test-only helpers 只在測試時可見 ----------
    #[test_only]
    public fun test_reg_owner(reg: &Registry): address {
        reg.owner
    }

    #[test_only]
    public fun test_inv_amount(inv: &Invoice): u64 {
        inv.amount_mist
    }

    #[test_only]
    public fun test_inv_status(inv: &Invoice): u8 {
        inv.status
    }

    #[test_only]
    public fun test_inv_buyer(inv: &Invoice): address {
    // 檔案頂部已經有：use std::option::{Self, Option};
    assert!(option::is_some(&inv.buyer), 0);
    *option::borrow(&inv.buyer)
    }

    #[test_only] public fun TEST_STATUS_ISSUED(): u8   { STATUS_ISSUED }
    #[test_only] public fun TEST_STATUS_ACCEPTED(): u8 { STATUS_ACCEPTED }
    #[test_only] public fun TEST_STATUS_PAID(): u8     { STATUS_PAID }
    #[test_only] public fun TEST_STATUS_VOIDED(): u8   { STATUS_VOIDED }
    #[test_only] public fun TEST_STATUS_ARCHIVED(): u8 { STATUS_ARCHIVED }
}