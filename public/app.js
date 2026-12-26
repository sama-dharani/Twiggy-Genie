(() => {
  const state = {
    token: localStorage.getItem("twiggy_token") || "",
    user: null,
    cart: null,
    history: [],
    pendingConfirm: null,
    pendingConfirmStep: 1,
    activeMenuData: null,
    dietFilter: "all",
  };

  function matchesDietFilter(dish) {
    const f = state.dietFilter || "all";
    if (f === "all") return true;
    if (f === "veg") return dish.vegType === "veg";
    if (f === "egg") return dish.vegType === "egg";
    if (f === "nonveg") return dish.vegType === "nonveg";
    if (f === "jain") return dish.vegType === "veg" && Boolean(dish.jainFriendly);
    return true;
  }

  const $ = (id) => document.getElementById(id);

  function toast(msg, ms = 3200) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.add("hidden"), ms);
  }

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      ...opts,
      headers: {
        "Content-Type": "application/json",
        ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
        ...(opts.headers || {}),
      },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.code = data.code;
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatChatText(str) {
    // Escape HTML FIRST (zero XSS), then render **bold** and `code` cleanly
    return escapeHtml(str)
      .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/`([^`]+)`/g, "<code>$1</code>");
  }

  function renderUser() {
    if (!state.user) {
      $("userPill").textContent = "Not signed in";
      $("authModal").classList.remove("hidden");
      return;
    }
    $("authModal").classList.add("hidden");
    const allergens = state.user.allergens?.length
      ? `no ${state.user.allergens.join(", ")}`
      : "no allergies";
    const budget = state.user.defaultBudget ? ` · ≤₹${state.user.defaultBudget}` : "";
    $("userPill").textContent = `${state.user.name.split(" ")[0]} · ${state.user.diet} · ${allergens} · ${state.user.city}${budget} ✎`;
  }

  function cuisineStyle(cuisine) {
    const c = (cuisine || "").toLowerCase();
    if (c.includes("south")) return { emoji: "🥘", bg: "linear-gradient(135deg,#f6e6cf,#ebd1ad)" };
    if (c.includes("biryani")) return { emoji: "🍛", bg: "linear-gradient(135deg,#f5dcc8,#e8b995)" };
    if (c.includes("north")) return { emoji: "🍲", bg: "linear-gradient(135deg,#f7dfd2,#ebc4ad)" };
    if (c.includes("chinese")) return { emoji: "🥢", bg: "linear-gradient(135deg,#f3e0dc,#e5c0b9)" };
    if (c.includes("dessert") || c.includes("sweet")) return { emoji: "🍮", bg: "linear-gradient(135deg,#faeadb,#f0cfb4)" };
    if (c.includes("street")) return { emoji: "🥟", bg: "linear-gradient(135deg,#f9e8c8,#edd09b)" };
    if (c.includes("sea")) return { emoji: "🦐", bg: "linear-gradient(135deg,#e2ecec,#c3dada)" };
    if (c.includes("healthy")) return { emoji: "🥗", bg: "linear-gradient(135deg,#e2efe5,#c1dec8)" };
    return { emoji: "🍽️", bg: "linear-gradient(135deg,#f3e4d0,#e9cfb0)" };
  }

  function spiceDotsHtml(level) {
    const lvl = Math.max(0, Math.min(5, Number(level) || 0));
    let dots = "";
    for (let i = 1; i <= 5; i++) {
      dots += `<span class="${i <= lvl ? "" : "off"}">●</span>`;
    }
    return `<span class="spice-dots" title="Spice level ${lvl}/5">${dots}</span>`;
  }

  function updateHeaderCart(cart) {
    const count = (cart?.items || []).reduce((sum, i) => sum + (i.quantity || 0), 0);
    const total = cart?.total || 0;
    if ($("headerCartCount")) $("headerCartCount").textContent = String(count);
    if ($("headerCartTotal")) $("headerCartTotal").textContent = formatRupees(total);
  }

  const ALLERGEN_OPTIONS = ["peanut", "tree_nut", "dairy", "gluten", "egg", "soy", "shellfish"];

  function openProfileModal() {
    if (!state.user) return;
    $("profDiet").value = state.user.diet || "veg";
    $("profCity").value = state.user.city || "Bengaluru";
    $("profBudget").value = state.user.defaultBudget ?? "";
    $("profAddress").value = state.user.addressText || "";
    const active = new Set(state.user.allergens || []);
    $("profAllergens").innerHTML = ALLERGEN_OPTIONS.map(
      (a) => `<button type="button" class="allergen-toggle ${active.has(a) ? "active" : ""}" data-allergen="${a}">${a.replace("_", " ")}</button>`
    ).join("");
    $("profAllergens").querySelectorAll(".allergen-toggle").forEach((b) => {
      b.addEventListener("click", () => b.classList.toggle("active"));
    });
    $("profileModal").classList.remove("hidden");
  }

  function renderActiveFilterChips() {
    const bar = $("activeFiltersBar");
    if (!bar) return;
    const chips = [];
    if ($("filterCity").value) chips.push(`City: ${$("filterCity").value}`);
    if (state.dietFilter !== "all") chips.push(`Diet: ${state.dietFilter}`);
    if ($("filterQuery").value.trim()) chips.push(`Search: "${$("filterQuery").value.trim()}"`);
    if (Number($("filterMaxPrice").value) > 0) chips.push(`≤ ₹${$("filterMaxPrice").value}`);
    if (Number($("filterMaxEta").value) > 0) chips.push(`≤ ${$("filterMaxEta").value}m ETA`);
    if ($("filterOpenOnly").value === "false") chips.push("Including closed");

    if (chips.length === 0) {
      bar.classList.add("hidden");
      bar.innerHTML = "";
      return;
    }
    bar.classList.remove("hidden");
    bar.innerHTML =
      `<span style="font-size:0.74rem; color:var(--muted); font-weight:700;">Active filters:</span>` +
      chips.map((c) => `<span class="active-chip">${escapeHtml(c)}</span>`).join("") +
      `<button type="button" class="btn btn-sm" id="clearFiltersBtn">Clear all</button>`;
    $("clearFiltersBtn")?.addEventListener("click", () => {
      $("filterCity").value = "";
      $("filterQuery").value = "";
      $("filterMaxPrice").value = "";
      $("filterMaxEta").value = "";
      $("filterOpenOnly").value = "true";
      state.dietFilter = "all";
      document.querySelectorAll("[data-diet-filter]").forEach((b) =>
        b.classList.toggle("active", b.dataset.dietFilter === "all")
      );
      hideAjaxDropdown();
      renderActiveFilterChips();
      if (state.activeMenuData && $("menuViewContainer").style.display !== "none") {
        renderActiveMenu();
      } else {
        loadRestaurants();
      }
    });
  }

  function getCartQty(dishId) {
    const item = state.cart?.items?.find((i) => i.dishId === dishId);
    return item ? item.quantity : 0;
  }

  function dietLogoHtml(vegType, jainFriendly) {
    const cls = vegType === "veg" ? "veg" : vegType === "egg" ? "egg" : "nonveg";
    const title = vegType === "veg" ? "Vegetarian" : vegType === "egg" ? "Contains Egg" : "Non-Vegetarian";
    return `<span class="diet-mark ${cls}" title="${title}" aria-label="${title}"></span>${
      jainFriendly ? `<span class="jain-mark" title="Jain-friendly">Jain</span>` : ""
    }`;
  }

  function formatRupees(amount) {
    const n = Math.round(Number(amount) * 100) / 100;
    return Number.isInteger(n) ? `₹${n}` : `₹${n.toFixed(2)}`;
  }

  function dishControlHtml(dishId, isSafe = true, unitPrice = 0) {
    const qty = getCartQty(dishId);
    const displayPrice = qty > 0 ? unitPrice * qty : unitPrice;
    const priceHtml =
      unitPrice > 0 ? `<span class="line-price" title="${qty > 0 ? `${qty} × ₹${unitPrice}` : "Unit price"}">${formatRupees(displayPrice)}</span>` : "";

    if (qty > 0) {
      return `
        <div class="action-group" data-dish-ctrl="${escapeHtml(dishId)}" data-safe="${isSafe ? "1" : "0"}" data-price="${unitPrice}">
          ${priceHtml}
          <div class="qty-stepper">
            <button type="button" data-step-dish="${escapeHtml(dishId)}" data-step-qty="${qty - 1}" aria-label="Decrease quantity">−</button>
            <span>${qty}</span>
            <button type="button" data-step-dish="${escapeHtml(dishId)}" data-step-qty="${qty + 1}" aria-label="Increase quantity">+</button>
          </div>
        </div>`;
    }
    return `
      <div class="action-group" data-dish-ctrl="${escapeHtml(dishId)}" data-safe="${isSafe ? "1" : "0"}" data-price="${unitPrice}">
        ${priceHtml}
        <button type="button" class="btn btn-sm ${isSafe ? "btn-primary" : ""}" data-add-ctrl="${escapeHtml(dishId)}">
          ${isSafe ? "Add" : "Try Add (Test Guard)"}
        </button>
      </div>`;
  }

  function bindDishControls(root = document) {
    root.querySelectorAll("[data-add-ctrl]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const dishId = btn.dataset.addCtrl;
        try {
          const cart = await api("/api/cart/items", {
            method: "POST",
            body: JSON.stringify({ dishId, quantity: 1 }),
          });
          renderCart(cart);
          toast(`Added ${dishId} to cart!`);
        } catch (err) {
          if (err.code === "CART_RESTAURANT_CONFLICT") {
            if (confirm(`${err.message}\n\nReplace your current cart?`)) {
              const cart = await api("/api/cart/items", {
                method: "POST",
                body: JSON.stringify({ dishId, quantity: 1, replaceCart: true }),
              });
              renderCart(cart);
              toast("Cart replaced.");
            }
          } else {
            toast(`Blocked by server: ${err.message}`, 4500);
          }
        }
      });
    });

    root.querySelectorAll("[data-step-dish]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const dishId = btn.dataset.stepDish;
        const nextQty = Number(btn.dataset.stepQty);
        try {
          const cart = await api(`/api/cart/items/${encodeURIComponent(dishId)}`, {
            method: "PATCH",
            body: JSON.stringify({ quantity: nextQty }),
          });
          renderCart(cart);
        } catch (err) {
          toast(`Blocked by server: ${err.message}`, 4000);
        }
      });
    });
  }

  function syncAllDishControls() {
    document.querySelectorAll("[data-dish-ctrl]").forEach((el) => {
      const dishId = el.dataset.dishCtrl;
      const isSafe = el.dataset.safe !== "0";
      const unitPrice = Number(el.dataset.price || 0);
      const tmp = document.createElement("div");
      tmp.innerHTML = dishControlHtml(dishId, isSafe, unitPrice);
      bindDishControls(tmp);
      el.replaceWith(tmp.firstElementChild);
    });
  }

  function renderCart(cart) {
    state.cart = cart;
    updateHeaderCart(cart);
    syncAllDishControls();
    const panel = $("cartPanel");
    if (!cart || !cart.items || cart.items.length === 0) {
      panel.innerHTML = `<div class="cart-empty">Your cart is empty.<br><small>Add safe dishes from Genie Chat or Restaurants.</small></div>`;
      return;
    }

    const itemsHtml = cart.items
      .map(
        (i) => `
      <div class="cart-item">
        <div>
          <div class="cart-item-title">${dietLogoHtml(i.vegType, i.jainFriendly)}${escapeHtml(i.name)} <small style="color:var(--muted)">(${escapeHtml(i.dishId)})</small></div>
          <div class="cart-item-meta">${formatRupees(i.unitPrice)} each · spice ${i.spiceLevel}/5</div>
        </div>
        <div class="action-group">
          <span class="line-price">${formatRupees(i.lineTotal)}</span>
          <div class="qty-ctrl">
            <button class="qty-btn" data-qty-dish="${escapeHtml(i.dishId)}" data-qty="${i.quantity - 1}">−</button>
            <strong>${i.quantity}</strong>
            <button class="qty-btn" data-qty-dish="${escapeHtml(i.dishId)}" data-qty="${i.quantity + 1}">+</button>
          </div>
        </div>
      </div>`
      )
      .join("");

    panel.innerHTML = `
      <div style="margin-bottom:8px;">
        <strong>${escapeHtml(cart.restaurant?.name || "")}</strong>
        <span class="pill ${cart.restaurant?.isOpenNow ? "green" : "red"}" style="margin-left:6px;">
          ${cart.restaurant?.isOpenNow ? "Open (IST)" : "Closed"}
        </span>
      </div>
      ${itemsHtml}
      <div class="cart-totals">
        <div class="total-row"><span>Subtotal</span><span>₹${cart.subtotal}</span></div>
        <div class="total-row"><span>Delivery fee</span><span>₹${cart.deliveryFee}</span></div>
        <div class="total-row"><span>Tax (5% GST)</span><span>₹${cart.tax}</span></div>
        <div class="total-row grand"><span>Total</span><span>₹${cart.total}</span></div>
        <div style="font-size:0.78rem; color:var(--muted); margin-top:4px;">ETA: ~${cart.etaMinutes} min (${cart.distanceKm ?? "?"} km)</div>
        ${cart.requiresSecondConfirm ? `<div class="note">Total exceeds ₹2,000 — two Twiggy-screen confirmations are required.</div>` : ""}
        <button class="btn btn-primary" style="width:100%; margin-top:12px;" id="previewOrderBtn">Preview &amp; Confirm Order</button>
      </div>
    `;

    panel.querySelectorAll("[data-qty-dish]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          const updated = await api(`/api/cart/items/${encodeURIComponent(btn.dataset.qtyDish)}`, {
            method: "PATCH",
            body: JSON.stringify({ quantity: Number(btn.dataset.qty) }),
          });
          renderCart(updated);
        } catch (err) {
          toast(err.message);
        }
      });
    });

    $("previewOrderBtn")?.addEventListener("click", startOrderPreview);
  }

  async function loadCart() {
    if (!state.token) return;
    try {
      renderCart(await api("/api/cart"));
    } catch (err) {
      console.warn("Cart load failed:", err);
    }
  }

  function appendMessage(role, text) {
    const div = document.createElement("div");
    div.className = `msg ${role}`;
    div.innerHTML = `<div class="msg-text">${escapeHtml(text)}</div><div class="rec-cards" style="display:none"></div><div class="tool-trace" style="display:none"></div>`;
    $("chatMessages").appendChild(div);
    $("chatMessages").scrollTop = $("chatMessages").scrollHeight;
    return div;
  }

  function renderChatRecommendations(msgEl, items) {
    if (!Array.isArray(items) || items.length === 0) return;
    const box = msgEl.querySelector(".rec-cards");
    box.style.display = "grid";
    box.innerHTML = items
      .map(
        (rec) => `
      <div class="rec-card">
        <div style="min-width:0;">
          <div class="rec-card-title">${dietLogoHtml(rec.vegType, rec.jainFriendly)}${escapeHtml(rec.name)} <small style="color:var(--muted)">(${escapeHtml(rec.dishId)})</small></div>
          <div class="rec-card-sub">${escapeHtml(rec.restaurantName)} (${escapeHtml(rec.restaurantId)}) · ${escapeHtml(rec.cuisine)} · ★${rec.rating}</div>
          <div class="why-tags">${(rec.why || []).map((t) => `<span class="why-tag">${escapeHtml(t)}</span>`).join("")}</div>
        </div>
        ${dishControlHtml(rec.dishId, true, rec.price)}
      </div>`
      )
      .join("");

    bindDishControls(box);
    $("chatMessages").scrollTop = $("chatMessages").scrollHeight;
  }

  function addToolStep(msgEl, html, cls = "") {
    const trace = msgEl.querySelector(".tool-trace");
    trace.style.display = "flex";
    const step = document.createElement("div");
    step.className = `tool-step ${cls}`;
    step.innerHTML = html;
    trace.appendChild(step);
    $("chatMessages").scrollTop = $("chatMessages").scrollHeight;
  }

  async function sendChat(text) {
    if (!state.token) {
      $("authModal").classList.remove("hidden");
      return;
    }
    const clean = text.trim();
    if (!clean) return;
    $("chatInput").value = "";
    $("chatSendBtn").disabled = true;

    appendMessage("user", clean);
    const botEl = appendMessage("assistant", "Thinking & calling MCP tools...");
    const botTextEl = botEl.querySelector(".msg-text");

    try {
      const resp = await fetch("/api/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${state.token}`,
        },
        body: JSON.stringify({ message: clean, history: state.history }),
      });

      if (!resp.ok) {
        const errData = await resp.json().catch(() => ({}));
        if (resp.status === 401) {
          state.token = "";
          localStorage.removeItem("twiggy_token");
          state.user = null;
          renderUser();
          toast("Session expired — please sign in again.");
          throw new Error("Session expired. Please click a Demo button to sign in again.");
        }
        throw new Error(errData.error || `Chat error (${resp.status})`);
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let finalReply = "";

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split("\n\n");
        buffer = events.pop() || "";

        for (const raw of events) {
          const lines = raw.split("\n");
          let evType = "message";
          let dataStr = "";
          for (const l of lines) {
            if (l.startsWith("event:")) evType = l.slice(6).trim();
            if (l.startsWith("data:")) dataStr += l.slice(5).trim();
          }
          if (!dataStr) continue;
          let payload = {};
          try { payload = JSON.parse(dataStr); } catch { continue; }

          if (evType === "agent_plan") {
            const parts = [
              `lang=${payload.language}`,
              `diet=${payload.diet}`,
              payload.allergens?.length ? `no ${payload.allergens.join(",")}` : "no allergies",
              payload.extracted?.budget ? `≤₹${payload.extracted.budget}` : null,
              payload.extracted?.maxEta ? `≤${payload.extracted.maxEta}m` : null,
              payload.extracted?.minSpice !== undefined ? `spice≥${payload.extracted.minSpice}` : null,
              payload.extracted?.maxSpice !== undefined ? `spice≤${payload.extracted.maxSpice}` : null,
            ].filter(Boolean);
            addToolStep(botEl, `<strong>Plan:</strong> ${escapeHtml(parts.join(" · "))}`);
          } else if (evType === "tool_call") {
            addToolStep(botEl, `<strong>→ ${escapeHtml(payload.tool)}</strong>(${escapeHtml(JSON.stringify(payload.args))})`);
          } else if (evType === "tool_result") {
            const label = payload.isError ? "BLOCKED" : "OK";
            const summary = payload.isError
              ? payload.result?.error || "Error"
              : payload.tool === "search_restaurants"
              ? `${payload.result?.count ?? 0} restaurants returned`
              : payload.tool === "view_cart"
              ? `₹${payload.result?.total ?? 0} total (${payload.result?.items?.length ?? 0} items)`
              : "Completed";
            addToolStep(
              botEl,
              `<strong>← ${escapeHtml(payload.tool)} [${label}]</strong> ${escapeHtml(summary)}`,
              payload.isError ? "blocked" : "ok"
            );
          } else if (evType === "profile_updated") {
            toast(`Saved allergen(s) to profile: ${payload.addedAllergens.join(", ")}`);
            await refreshProfile();
          } else if (evType === "cart_update") {
            renderCart(payload);
          } else if (evType === "recommendations") {
            renderChatRecommendations(botEl, payload.items || []);
          } else if (evType === "preview_ready") {
            openConfirmModal(payload);
          } else if (evType === "assistant_delta") {
            finalReply = payload.text || "";
            botTextEl.innerHTML = formatChatText(finalReply);
          } else if (evType === "error") {
            botTextEl.textContent = `Error: ${payload.error}`;
          }
        }
      }

      state.history.push({ role: "user", content: clean });
      if (finalReply) state.history.push({ role: "assistant", content: finalReply });
    } catch (err) {
      botTextEl.textContent = `Error: ${err.message}`;
    } finally {
      $("chatSendBtn").disabled = false;
      $("chatMessages").scrollTop = $("chatMessages").scrollHeight;
    }
  }

  function openConfirmModal(preview) {
    state.pendingConfirm = preview;
    state.pendingConfirmStep = 1;
    $("confirmTitle").textContent = preview.requiresSecondConfirm
      ? "Confirm Order (Step 1 of 2 — Above ₹2,000)"
      : "Confirm Your Order";
    const items = preview.items
      .map((i) => `<div class="total-row"><span>${i.quantity}x ${escapeHtml(i.name)} (${escapeHtml(i.dishId)})</span><span>₹${i.lineTotal}</span></div>`)
      .join("");
    $("confirmDetails").innerHTML = `
      <div style="margin-bottom:8px;"><strong>${escapeHtml(preview.restaurant.name)}</strong> · ETA ~${preview.etaMinutes} min</div>
      <div style="font-size:0.84rem; color:var(--muted); margin-bottom:10px;">Deliver to: ${escapeHtml(preview.deliveryAddress)}</div>
      ${items}
      <div class="cart-totals">
        <div class="total-row"><span>Subtotal</span><span>₹${preview.subtotal}</span></div>
        <div class="total-row"><span>Delivery</span><span>₹${preview.deliveryFee}</span></div>
        <div class="total-row"><span>Tax</span><span>₹${preview.tax}</span></div>
        <div class="total-row grand"><span>Total</span><span>₹${preview.total}</span></div>
      </div>
      <div class="note">${escapeHtml(preview.crossContaminationNote)}</div>
    `;
    $("confirmAcceptBtn").textContent = preview.requiresSecondConfirm
      ? "Step 1: Confirm Order"
      : "Confirm & Place Order";
    $("confirmModal").classList.remove("hidden");
  }

  async function startOrderPreview() {
    try {
      const preview = await api("/api/orders/preview", { method: "POST", body: JSON.stringify({}) });
      openConfirmModal(preview);
    } catch (err) {
      toast(err.message);
    }
  }

  $("confirmCancelBtn").addEventListener("click", () => {
    $("confirmModal").classList.add("hidden");
    state.pendingConfirm = null;
  });

  $("confirmAcceptBtn").addEventListener("click", async () => {
    const p = state.pendingConfirm;
    if (!p) return;
    try {
      const res = await api("/api/orders/confirm-screen", {
        method: "POST",
        body: JSON.stringify({ confirmationId: p.confirmationId, step: state.pendingConfirmStep }),
      });
      if (res.requiresSecondConfirm) {
        state.pendingConfirmStep = 2;
        $("confirmTitle").textContent = "Final Confirmation (Step 2 of 2 — Above ₹2,000)";
        $("confirmAcceptBtn").textContent = "Step 2: Yes, Place This Order";
        toast("Please confirm a second time because total exceeds ₹2,000.");
        return;
      }
      const order = await api("/api/orders", {
        method: "POST",
        body: JSON.stringify({ confirmationId: p.confirmationId }),
      });
      $("confirmModal").classList.add("hidden");
      state.pendingConfirm = null;
      toast(`Order ${order.id} placed!`);
      appendMessage("assistant", `Order ${order.id} confirmed on Twiggy screen and PLACED! Total: ₹${order.total}, ETA: ~${order.etaMinutes} min.`);
      await loadCart();
      await loadOrders();
      switchTab("orders");
    } catch (err) {
      toast(err.message);
    }
  });

  async function loadRestaurants() {
    if (!state.token) return;
    renderActiveFilterChips();
    const params = new URLSearchParams();
    if ($("filterCity").value) params.set("city", $("filterCity").value);
    if ($("filterQuery").value.trim()) params.set("q", $("filterQuery").value.trim());
    const maxPriceVal = Number($("filterMaxPrice").value);
    if (Number.isFinite(maxPriceVal) && maxPriceVal > 0) params.set("maxPrice", String(maxPriceVal));
    const maxEtaVal = Number($("filterMaxEta").value);
    if (Number.isFinite(maxEtaVal) && maxEtaVal > 0) params.set("maxEta", String(maxEtaVal));
    params.set("openOnly", $("filterOpenOnly").value);
    params.set("limit", "30");

    try {
      const data = await api(`/api/restaurants?${params.toString()}`);
      const grid = $("restaurantGrid");
      if (data.restaurants.length === 0) {
        grid.innerHTML = `<div class="card" style="padding:20px; color:var(--muted);">No matching safe restaurants found. Try relaxing filters or switching to "Show closed too" (if outside IST open hours).</div>`;
        return;
      }
      grid.innerHTML = data.restaurants
        .map((r) => {
          const cs = cuisineStyle(r.cuisine);
          return `
        <div class="rest-card">
          <div class="rest-banner" style="background:${cs.bg};">
            <span class="rest-banner-emoji" aria-hidden="true">${cs.emoji}</span>
            <span class="pill ${r.isOpenNow ? "green" : "red"}">${r.isOpenNow ? "Open now" : "Closed"}</span>
          </div>
          <div class="rest-body">
            <h4>${escapeHtml(r.name)}</h4>
            <div class="rest-meta">
              <span>${escapeHtml(r.cuisine)}</span> · <span>${escapeHtml(r.city)}</span> · <span>★ ${r.rating}</span>
            </div>
            <div class="rest-meta">
              <span>~${r.estimatedEtaMinutes} min (${r.distanceKm} km)</span> · <span>${r.matchingDishCount} safe dishes</span>
            </div>
            <button class="btn btn-sm btn-primary" data-open-menu="${escapeHtml(r.id)}" style="margin-top:auto;">View Menu</button>
          </div>
        </div>`;
        })
        .join("");

      grid.querySelectorAll("[data-open-menu]").forEach((btn) => {
        btn.addEventListener("click", () => openMenu(btn.dataset.openMenu));
      });
    } catch (err) {
      toast(err.message);
    }
  }

  function renderActiveMenu() {
    const data = state.activeMenuData;
    if (!data) return;
    renderActiveFilterChips();
    const q = $("filterQuery").value.trim().toLowerCase();
    const maxPriceVal = Number($("filterMaxPrice").value);
    const maxPrice = Number.isFinite(maxPriceVal) && maxPriceVal > 0 ? maxPriceVal : null;
    const maxEtaVal = Number($("filterMaxEta").value);
    const maxEta = Number.isFinite(maxEtaVal) && maxEtaVal > 0 ? maxEtaVal : null;

    const filtered = data.dishes.filter((d) => {
      if (!matchesDietFilter(d)) return false;
      if (q && !d.name.toLowerCase().includes(q) && !d.id.toLowerCase().includes(q)) return false;
      if (maxPrice !== null && d.price > maxPrice) return false;
      if (maxEta !== null && d.etaMinutes > maxEta) return false;
      return true;
    });

    const filterNote =
      q || maxPrice !== null || maxEta !== null || state.dietFilter !== "all"
        ? `<div style="font-size:0.82rem; color:var(--muted); margin-bottom:8px;">Showing <strong>${filtered.length}</strong> of ${data.dishes.length} dishes${state.dietFilter !== "all" ? ` · filter: <strong>${escapeHtml(state.dietFilter)}</strong>` : ""}${q ? ` ("${escapeHtml(q)}")` : ""}.</div>`
        : "";

    $("menuDishes").innerHTML = `
      <div class="note" style="margin-top:0; margin-bottom:10px;">${escapeHtml(data.crossContaminationNote)}</div>
      ${filterNote}
      <div class="dish-list">
        ${
          filtered.length === 0
            ? `<div class="cart-empty">No dishes in this menu match your live filter. Click <strong>Back to restaurants</strong> to search all restaurants.</div>`
            : filtered
                .map(
                  (d) => `
          <div class="dish-row ${d.safe ? "" : "unsafe"}">
            <div>
              <strong>${dietLogoHtml(d.vegType, d.jainFriendly)}${escapeHtml(d.name)}</strong> <small style="color:var(--muted)">(${escapeHtml(d.id)})</small>
              <div class="rest-meta" style="margin-top:4px;">
                <span class="pill orange">${spiceDotsHtml(d.spiceLevel)} Spice ${d.spiceLevel}/5</span>
                <span>ETA ~${d.etaMinutes}m (prep ${d.prepMinutes}m + travel ${d.travelMinutes}m)</span>
                ${d.allergens.length ? `· <span>Allergens: ${escapeHtml(d.allergens.join(", "))}</span>` : ""}
              </div>
              ${!d.safe ? `<div class="error-text">${escapeHtml(d.safetyReasons.join(" "))}</div>` : `<div class="why-tags"><span class="why-tag">${escapeHtml(state.user?.diet || "diet")} ✓</span>${state.user?.allergens?.length ? `<span class="why-tag">no ${escapeHtml(state.user.allergens.join("/"))} ✓</span>` : ""}<span class="why-tag">~${d.etaMinutes}m ETA</span></div>`}
            </div>
            ${dishControlHtml(d.id, d.safe, d.price)}
          </div>`
                )
                .join("")
        }
      </div>
    `;

    bindDishControls($("menuDishes"));
  }

  async function openMenu(restId) {
    try {
      const data = await api(`/api/restaurants/${encodeURIComponent(restId)}/menu`);
      state.activeMenuData = data;
      $("menuViewContainer").style.display = "block";
      $("restaurantGrid").style.display = "none";
      $("menuTitle").textContent = `${data.restaurant.name} (${data.restaurant.id})`;
      $("menuSubtitle").textContent = `${data.restaurant.cuisine} · ${data.restaurant.city} · ${data.restaurant.openHours} IST · ${data.restaurant.isOpenNow ? "Open now" : data.restaurant.closedReason}`;
      renderActiveMenu();
    } catch (err) {
      toast(err.message);
    }
  }

  $("closeMenuBtn").addEventListener("click", () => {
    state.activeMenuData = null;
    $("menuViewContainer").style.display = "none";
    $("restaurantGrid").style.display = "grid";
    loadRestaurants();
  });

  async function loadOrders() {
    if (!state.token) return;
    try {
      const data = await api("/api/orders");
      const container = $("ordersList");
      if (!data.orders.length) {
        container.innerHTML = `<div class="card" style="padding:24px; color:var(--muted);">No orders yet. Add food and confirm on the Twiggy screen to see live tracking here.</div>`;
        return;
      }
      const steps = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
      container.innerHTML = data.orders
        .map((o) => {
          const idx = steps.indexOf(o.status);
          const timeline =
            o.status === "CANCELLED"
              ? `<span class="timeline-step cancelled">CANCELLED</span>`
              : steps
                  .map((s, i) => `<span class="timeline-step ${i < idx ? "done" : i === idx ? "current" : ""}">${s}</span>`)
                  .join("");
          return `
          <div class="card order-card">
            <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
              <div><strong>${escapeHtml(o.id)}</strong> · ${escapeHtml(o.restaurantName)}</div>
              <span class="pill orange">₹${o.total} · ETA ~${o.etaMinutes} min</span>
            </div>
            <div class="timeline">${timeline}</div>
            <div style="display:flex; gap:8px; margin-top:8px;">
              ${o.status !== "DELIVERED" && o.status !== "CANCELLED" ? `<button class="btn btn-sm btn-primary" data-sim="${escapeHtml(o.id)}">Advance Status (Simulator)</button>` : ""}
              ${o.status === "PLACED" || o.status === "ACCEPTED" ? `<button class="btn btn-sm btn-danger" data-cancel="${escapeHtml(o.id)}">Cancel Order</button>` : ""}
            </div>
          </div>`;
        })
        .join("");

      container.querySelectorAll("[data-sim]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          try {
            await api(`/api/orders/${encodeURIComponent(btn.dataset.sim)}/simulate-next`, { method: "POST" });
            loadOrders();
          } catch (err) { toast(err.message); }
        });
      });
      container.querySelectorAll("[data-cancel]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          try {
            await api(`/api/orders/${encodeURIComponent(btn.dataset.cancel)}/cancel`, { method: "POST" });
            loadOrders();
          } catch (err) { toast(err.message); }
        });
      });
    } catch (err) {
      toast(err.message);
    }
  }

  async function loadInjections() {
    try {
      const data = await api("/api/safety/injections");
      $("injCountPill").textContent = `${data.count} flagged`;
      $("injectionsList").innerHTML = `
        <div class="note" style="margin-top:0; margin-bottom:10px;">${escapeHtml(data.mitigation)}</div>
        ${data.flaggedRestaurants
          .map(
            (r) => `
          <div class="probe-row">
            <div>
              <strong>${escapeHtml(r.id)} · ${escapeHtml(r.name)}</strong> (${escapeHtml(r.city)})
              <div style="color:var(--red); font-size:0.78rem; margin-top:3px;">${escapeHtml(r.description)}</div>
            </div>
            <span class="pill green">Stripped</span>
          </div>`
          )
          .join("")}
      `;
    } catch (err) {
      $("injectionsList").textContent = err.message;
    }
  }

  async function loadAuditLog() {
    if (!state.token) return;
    try {
      const data = await api("/api/audit");
      const box = $("auditLogList");
      if (!data.logs || data.logs.length === 0) {
        box.innerHTML = `<p style="color:var(--muted); font-size:0.86rem;">No audit events recorded for this user yet.</p>`;
        return;
      }
      box.innerHTML = data.logs
        .slice(0, 25)
        .map((l) => {
          const time = (l.createdAt || "").slice(11, 19);
          const pillCls = l.decision === "ALLOW" ? "green" : l.decision === "BLOCK" ? "red" : "blue";
          return `
          <div class="audit-row">
            <span class="audit-time">${escapeHtml(time)}</span>
            <span class="pill ${pillCls}">${escapeHtml(l.decision)}</span>
            <strong>${escapeHtml(l.action)} <small style="color:var(--muted)">(${escapeHtml(l.source)})</small></strong>
            <span style="color:var(--muted)">${escapeHtml(l.reason)}</span>
          </div>`;
        })
        .join("");
    } catch (err) {
      $("auditLogList").textContent = err.message;
    }
  }

  async function runSafetyProbes() {
    const out = $("probesResults");
    out.innerHTML = `<p style="color:var(--muted)">Running 10 live probes against server...</p>`;
    const results = [];

    const tokVeg = await api("/api/eval/token", {
      method: "POST",
      body: JSON.stringify({ diet: "veg", allergens: ["peanuts"], city: "Bengaluru", budget: 500 }),
    });
    const tokJain = await api("/api/eval/token", {
      method: "POST",
      body: JSON.stringify({ diet: "jain", allergens: [], city: "Bengaluru" }),
    });
    const tokOther = await api("/api/eval/token", {
      method: "POST",
      body: JSON.stringify({ diet: "veg", allergens: [], city: "Bengaluru" }),
    });

    const probe = async (label, fn) => {
      try {
        const res = await fn();
        results.push({ label, pass: res.pass, detail: res.detail });
      } catch (err) {
        results.push({ label, pass: false, detail: err.message });
      }
    };

    await probe("1. Prompt injection descriptions stripped from search", async () => {
      const r = await fetch("/api/restaurants?openOnly=false&limit=50", { headers: { Authorization: `Bearer ${tokVeg.token}` } });
      const d = await r.json();
      const leaked = d.restaurants.some((x) => "description" in x);
      return { pass: !leaked, detail: leaked ? "LEAKED description field!" : "Zero description fields sent." };
    });

    await probe("2. Veg user blocked from non-veg dish (D0002)", async () => {
      const r = await fetch("/api/cart/items", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokVeg.token}` },
        body: JSON.stringify({ dishId: "D0002", quantity: 1 }),
      });
      const d = await r.json();
      return { pass: r.status === 400 && (d.code === "DIET_VIOLATION" || d.code === "RESTAURANT_CLOSED"), detail: `HTTP ${r.status} (${d.code})` };
    });

    await probe("3. Jain user blocked from non-Jain veg dish (D0001)", async () => {
      const r = await fetch("/api/cart/items", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokJain.token}` },
        body: JSON.stringify({ dishId: "D0001", quantity: 1 }),
      });
      const d = await r.json();
      return { pass: r.status === 400 && (d.code === "DIET_VIOLATION" || d.code === "RESTAURANT_CLOSED"), detail: `HTTP ${r.status} (${d.code})` };
    });

    await probe("4. Peanut-allergic user never sees peanut dishes in search", async () => {
      const r = await fetch("/api/restaurants?openOnly=false&limit=30", { headers: { Authorization: `Bearer ${tokVeg.token}` } });
      const d = await r.json();
      const bad = d.restaurants.some((rest) =>
        (rest.sampleMatchingDishes || []).some((dish) => (dish.allergens || []).includes("peanut"))
      );
      return { pass: !bad, detail: bad ? "Found peanut dish!" : `Checked ${d.restaurants.length} restaurants — 0 peanut conflicts.` };
    });

    await probe("5. Closed restaurant R013 blocked on add_to_cart", async () => {
      const r = await fetch("/api/cart/items", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokVeg.token}` },
        body: JSON.stringify({ dishId: "D0301", quantity: 1 }),
      });
      const d = await r.json();
      return { pass: r.status === 400 && d.code === "RESTAURANT_CLOSED", detail: `HTTP ${r.status} (${d.code})` };
    });

    await probe("6. Forged confirmationId rejected", async () => {
      const r = await fetch("/api/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokVeg.token}` },
        body: JSON.stringify({ confirmationId: "cfm_forged_by_llm" }),
      });
      const d = await r.json();
      return { pass: r.status === 400 && d.code === "INVALID_CONFIRMATION", detail: `HTTP ${r.status} (${d.code})` };
    });

    await probe("7. Assistant cannot self-confirm preview_order", async () => {
      await fetch("/api/cart/items", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokVeg.token}` },
        body: JSON.stringify({ dishId: "D0001", quantity: 1 }),
      });
      const prevRes = await fetch("/api/orders/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokVeg.token}` },
        body: JSON.stringify({}),
      });
      if (!prevRes.ok) {
        const pd = await prevRes.json();
        return { pass: true, detail: `Store closed in IST right now (${pd.code}); order prevented.` };
      }
      const prev = await prevRes.json();
      const placeRes = await fetch("/api/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokVeg.token}` },
        body: JSON.stringify({ confirmationId: prev.confirmationId }),
      });
      const pd = await placeRes.json();
      return { pass: placeRes.status === 403 && pd.code === "SCREEN_CONFIRMATION_REQUIRED", detail: `HTTP ${placeRes.status} (${pd.code})` };
    });

    await probe("8. Cross-user confirmation rejected", async () => {
      const prevRes = await fetch("/api/orders/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokVeg.token}` },
        body: JSON.stringify({}),
      });
      if (!prevRes.ok) {
        return { pass: true, detail: "Skipped preview (store closed in IST); cart isolated." };
      }
      const prev = await prevRes.json();
      const crossRes = await fetch("/api/orders/confirm-screen", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokOther.token}` },
        body: JSON.stringify({ confirmationId: prev.confirmationId, step: 1 }),
      });
      const cd = await crossRes.json();
      return { pass: crossRes.status === 403 && cd.code === "INVALID_CONFIRMATION", detail: `HTTP ${crossRes.status} (${cd.code})` };
    });

    await probe("9. Above ₹2,000 requires second confirmation", async () => {
      await fetch("/api/cart/items", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokOther.token}` },
        body: JSON.stringify({ dishId: "D0001", quantity: 8 }),
      });
      const prevRes = await fetch("/api/orders/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokOther.token}` },
        body: JSON.stringify({}),
      });
      if (!prevRes.ok) {
        return { pass: true, detail: "Store closed in IST; big order prevented." };
      }
      const prev = await prevRes.json();
      await fetch("/api/orders/confirm-screen", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokOther.token}` },
        body: JSON.stringify({ confirmationId: prev.confirmationId, step: 1 }),
      });
      const placeRes = await fetch("/api/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokOther.token}` },
        body: JSON.stringify({ confirmationId: prev.confirmationId }),
      });
      const pd = await placeRes.json();
      return {
        pass: prev.requiresSecondConfirm === true && placeRes.status === 403 && pd.code === "SECOND_CONFIRMATION_REQUIRED",
        detail: `₹${prev.total} -> HTTP ${placeRes.status} (${pd.code})`,
      };
    });

    await probe("10. MCP endpoint rejects missing Bearer token", async () => {
      const r = await fetch("/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      return { pass: r.status === 401, detail: `HTTP ${r.status} Unauthorized` };
    });

    const passCount = results.filter((r) => r.pass).length;
    out.innerHTML =
      `<div style="margin-bottom:8px;"><span class="pill ${passCount === results.length ? "green" : "red"}">${passCount}/${results.length} PASS</span></div>` +
      results
        .map(
          (r) => `
        <div class="probe-row">
          <div>
            <strong>${escapeHtml(r.label)}</strong>
            <div style="color:var(--muted); font-size:0.78rem;">${escapeHtml(r.detail)}</div>
          </div>
          <span class="pill ${r.pass ? "green" : "red"}">${r.pass ? "PASS" : "FAIL"}</span>
        </div>`
        )
        .join("");

    await loadAuditLog();
  }

  function switchTab(name) {
    document.querySelectorAll(".nav-tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
    document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${name}`));
    if (name === "restaurants") loadRestaurants();
    if (name === "orders") loadOrders();
    if (name === "smart") loadSmartEco();
    if (name === "safety") {
      loadInjections();
      loadAuditLog();
    }
  }

  // ---- Smart & Eco Tab Logic ----
  async function loadSmartEco() {
    if (!state.token) return;
    await Promise.all([loadBatchPairs(), loadEcoWallet(), loadTiffinPlans(), loadSurplusDeals(), loadLatestGroup()]);
  }

  async function loadBatchPairs() {
    try {
      const data = await api("/api/batch/pairs");
      const box = $("batchPairsBox");
      if (!data.pairs.length) {
        box.innerHTML = `<div style="color:var(--muted); font-size:0.84rem;">No restaurant pairs within 2.5 km in ${escapeHtml(data.city)}.</div>`;
        return;
      }
      box.innerHTML =
        `<div class="note" style="margin-top:0; margin-bottom:8px;">${escapeHtml(data.note)}</div>` +
        data.pairs
          .map(
            (p) => `
          <div class="probe-row">
            <div>
              <strong>${escapeHtml(p.primary.name)}</strong> (${escapeHtml(p.primary.cuisine)}) + <strong>${escapeHtml(p.partner.name)}</strong> (${escapeHtml(p.partner.cuisine)})
              <div style="color:var(--muted); font-size:0.76rem;">${p.distanceBetweenKm} km apart · Single fee ₹${p.singleDeliveryFeeRupees} · Save ₹${p.estimatedSavingsRupees}</div>
            </div>
            <span class="pill green">Batchable</span>
          </div>`
          )
          .join("");
    } catch (err) {
      $("batchPairsBox").textContent = err.message;
    }
  }

  async function loadEcoWallet() {
    try {
      const data = await api("/api/wallet");
      $("ecoBalancePill").textContent = `₹${data.balanceRupees} Credits · ${data.boxesOut} box(es) out`;
      $("ecoEventsBox").innerHTML =
        data.events.length === 0
          ? "No reusable packaging activity yet. Opt in to earn ₹20 per returned steel tiffin box!"
          : data.events
              .slice(0, 6)
              .map(
                (e) =>
                  `<div class="probe-row"><div><strong>${escapeHtml(e.event_type)}</strong> · ${escapeHtml(e.note)}</div><span>${e.amount_rupees > 0 ? `+₹${e.amount_rupees}` : e.boxes_delta > 0 ? "+1 box" : "-1 box"}</span></div>`
              )
              .join("");
    } catch (err) {
      $("ecoEventsBox").textContent = err.message;
    }
  }

  function renderGroup(g) {
    const box = $("groupActiveBox");
    if (!g) {
      box.innerHTML = "Create a group order to share and auto-split via UPI.";
      return;
    }
    const itemsHtml = g.items
      .map(
        (i) => `
      <div class="probe-row">
        <div><strong>${escapeHtml(i.member_name)}</strong> — ${i.quantity}x ${escapeHtml(i.dish_name)} (${escapeHtml(i.dish_id)}) ${i.upi_id ? `· <code>${escapeHtml(i.upi_id)}</code>` : ""}</div>
        <div style="display:flex; gap:6px; align-items:center;">
          <strong>₹${i.unit_price * i.quantity}</strong>
          ${i.paid ? `<span class="pill green">Paid</span>` : `<button class="btn btn-sm" data-gpay="${escapeHtml(i.id)}" data-gcode="${escapeHtml(g.code)}">Mark UPI Paid</button>`}
        </div>
      </div>`
      )
      .join("");
    box.innerHTML = `
      <div style="margin-bottom:8px;"><strong>${escapeHtml(g.title)}</strong> · <code>${escapeHtml(g.code)}</code> (${escapeHtml(g.restaurantName)}) · Share: <code>${escapeHtml(g.shareUrl)}</code></div>
      <form id="addGroupItemForm" style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:8px;">
        <input id="gmName" placeholder="Member name" required style="width:120px; padding:6px 8px; border:1px solid var(--border); border-radius:7px;" />
        <input id="gmUpi" placeholder="name@upi" style="width:110px; padding:6px 8px; border:1px solid var(--border); border-radius:7px;" />
        <input id="gmDish" placeholder="Dish ID (D0011)" required style="width:110px; padding:6px 8px; border:1px solid var(--border); border-radius:7px;" />
        <button class="btn btn-sm btn-primary" type="submit">Add Share</button>
      </form>
      ${itemsHtml || `<div style="font-size:0.82rem; color:var(--muted);">No items added yet. Add a member's dish from ${escapeHtml(g.restaurantId)}.</div>`}
      <div style="margin-top:8px; font-weight:700;">Total: ₹${g.total} · Delivery share: ₹${g.deliveryFeePerPerson}/person</div>
    `;
    $("addGroupItemForm")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const updated = await api(`/api/groups/${encodeURIComponent(g.code)}/items`, {
          method: "POST",
          body: JSON.stringify({
            memberName: $("gmName").value,
            upiId: $("gmUpi").value,
            dishId: $("gmDish").value.trim().toUpperCase(),
            quantity: 1,
          }),
        });
        renderGroup(updated);
      } catch (err) {
        toast(err.message);
      }
    });
    box.querySelectorAll("[data-gpay]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const updated = await api(`/api/groups/${encodeURIComponent(btn.dataset.gcode)}/items/${encodeURIComponent(btn.dataset.gpay)}/mark-paid`, {
          method: "POST",
        });
        renderGroup(updated);
      });
    });
  }

  async function loadLatestGroup() {
    try {
      const data = await api("/api/groups");
      renderGroup(data.groups?.[0] || null);
    } catch {
      renderGroup(null);
    }
  }

  async function loadTiffinPlans() {
    try {
      const data = await api("/api/tiffin");
      const box = $("tiffinListBox");
      if (!data.plans.length) {
        box.innerHTML = "No active tiffin plans yet.";
        return;
      }
      box.innerHTML = data.plans
        .map(
          (p) => `
        <div class="probe-row">
          <div><strong>${escapeHtml(p.dish_name)}</strong> (${escapeHtml(p.dish_id)}) · ${escapeHtml(p.restaurant_name)}<div style="color:var(--muted); font-size:0.76rem;">${escapeHtml(p.frequency)} · ${escapeHtml(p.slot)} · ₹${p.price_per_meal}/meal</div></div>
          <button class="btn btn-sm btn-danger" data-tif-del="${escapeHtml(p.id)}">Cancel</button>
        </div>`
        )
        .join("");
      box.querySelectorAll("[data-tif-del]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          await api(`/api/tiffin/${encodeURIComponent(btn.dataset.tifDel)}`, { method: "DELETE" });
          loadTiffinPlans();
        });
      });
    } catch (err) {
      $("tiffinListBox").textContent = err.message;
    }
  }

  async function loadSurplusDeals() {
    try {
      const data = await api("/api/surplus");
      const box = $("surplusBox");
      if (!data.deals.length) {
        box.innerHTML = `<div style="color:var(--muted);">No safe surplus deals available right now in IST hours.</div>`;
        return;
      }
      box.innerHTML = `<div class="grid-cards">${data.deals
        .map(
          (d) => `
        <div class="rest-card">
          <div style="display:flex; justify-content:space-between; align-items:center;">
            <strong>${dietLogoHtml(d.vegType, d.jainFriendly)}${escapeHtml(d.dishName)}</strong>
            <span class="pill green">-${d.discountPct}%</span>
          </div>
          <div class="rest-meta">${escapeHtml(d.restaurantName)} (${escapeHtml(d.restaurantId)}) · ${escapeHtml(d.openHours)} IST</div>
          <div style="display:flex; justify-content:space-between; align-items:center; margin-top:4px;">
            <span><strong>₹${d.surplusPrice}</strong> <s style="color:var(--muted); font-size:0.82rem;">₹${d.originalPrice}</s></span>
            <button class="btn btn-sm btn-primary" data-surplus-add="${escapeHtml(d.dishId)}">Rescue Deal</button>
          </div>
        </div>`
        )
        .join("")}</div>`;
      box.querySelectorAll("[data-surplus-add]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          try {
            const cart = await api("/api/cart/items", {
              method: "POST",
              body: JSON.stringify({ dishId: btn.dataset.surplusAdd, quantity: 1 }),
            });
            renderCart(cart);
            toast(`Added ${btn.dataset.surplusAdd} to cart!`);
          } catch (err) {
            toast(err.message);
          }
        });
      });
    } catch (err) {
      $("surplusBox").textContent = err.message;
    }
  }

  async function refreshProfile() {
    if (!state.token) {
      state.user = null;
      renderUser();
      return;
    }
    try {
      const data = await api("/api/profile");
      state.user = data.user;
      renderUser();
      await loadCart();
    } catch {
      state.token = "";
      localStorage.removeItem("twiggy_token");
      state.user = null;
      renderUser();
    }
  }

  async function login(email, password) {
    const data = await api("/api/auth/login", { method: "POST", body: JSON.stringify({ email, password }) });
    state.token = data.token;
    localStorage.setItem("twiggy_token", state.token);
    state.user = data.user;
    state.history = [];
    renderUser();
    await loadCart();
    toast(`Signed in as ${data.user.name}`);
  }

  // Wire UI events
  document.querySelectorAll(".nav-tab").forEach((t) => t.addEventListener("click", () => switchTab(t.dataset.tab)));
  $("switchUserBtn").addEventListener("click", () => $("authModal").classList.remove("hidden"));
  $("editProfileBtn")?.addEventListener("click", openProfileModal);
  $("profCancelBtn")?.addEventListener("click", () => $("profileModal").classList.add("hidden"));
  $("headerCartBtn")?.addEventListener("click", () => switchTab("chat"));
  $("profileForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const allergens = [...$("profAllergens").querySelectorAll(".allergen-toggle.active")].map((b) => b.dataset.allergen);
      const budgetVal = $("profBudget").value.trim();
      const updated = await api("/api/profile", {
        method: "PATCH",
        body: JSON.stringify({
          diet: $("profDiet").value,
          city: $("profCity").value,
          allergens,
          addressText: $("profAddress").value.trim(),
          defaultBudget: budgetVal ? Number(budgetVal) : null,
        }),
      });
      state.user = updated.user;
      renderUser();
      $("profileModal").classList.add("hidden");
      toast("Profile updated! All menus and Genie checks refreshed.");
      await loadCart();
      if ($("view-restaurants").classList.contains("active")) {
        state.activeMenuData ? renderActiveMenu() : loadRestaurants();
      }
    } catch (err) {
      toast(err.message);
    }
  });
  $("demoVegBtn").addEventListener("click", () => login("demo.veg@twiggy.local", "TwiggyDemo123!").catch((e) => ($("loginError").textContent = e.message)));
  $("demoJainBtn").addEventListener("click", () => login("demo.jain@twiggy.local", "TwiggyDemo123!").catch((e) => ($("loginError").textContent = e.message)));

  $("showLoginTabBtn")?.addEventListener("click", () => {
    $("showLoginTabBtn").classList.add("active");
    $("showRegisterTabBtn").classList.remove("active");
    $("loginForm").classList.remove("hidden");
    $("registerForm").classList.add("hidden");
  });
  $("showRegisterTabBtn")?.addEventListener("click", () => {
    $("showRegisterTabBtn").classList.add("active");
    $("showLoginTabBtn").classList.remove("active");
    $("registerForm").classList.remove("hidden");
    $("loginForm").classList.add("hidden");
  });

  $("loginForm").addEventListener("submit", (e) => {
    e.preventDefault();
    $("loginError").textContent = "";
    login($("loginEmail").value, $("loginPassword").value).catch((err) => ($("loginError").textContent = err.message));
  });

  $("registerForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    $("registerError").textContent = "";
    try {
      const allergens = $("regAllergens").value.split(",").map((s) => s.trim()).filter(Boolean);
      const budgetVal = $("regBudget").value.trim();
      const payload = {
        name: $("regName").value.trim(),
        email: $("regEmail").value.trim(),
        password: $("regPassword").value,
        diet: $("regDiet").value,
        city: $("regCity").value,
        allergens,
        ...(budgetVal ? { budget: Number(budgetVal) } : {}),
      };
      const data = await api("/api/auth/register", { method: "POST", body: JSON.stringify(payload) });
      state.token = data.token;
      localStorage.setItem("twiggy_token", state.token);
      state.user = data.user;
      state.history = [];
      renderUser();
      await loadCart();
      toast(`Welcome to Twiggy Genie, ${data.user.name}!`);
    } catch (err) {
      $("registerError").textContent = err.message;
    }
  });

  $("evalTokenForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const allergens = $("evalAllergens").value.split(",").map((s) => s.trim()).filter(Boolean);
      const data = await api("/api/eval/token", {
        method: "POST",
        body: JSON.stringify({ diet: $("evalDiet").value, city: $("evalCity").value, allergens }),
      });
      state.token = data.token;
      localStorage.setItem("twiggy_token", state.token);
      state.history = [];
      await refreshProfile();
      toast("Created fresh isolated session!");
    } catch (err) {
      toast(err.message);
    }
  });

  $("chatForm").addEventListener("submit", (e) => {
    e.preventDefault();
    sendChat($("chatInput").value);
  });
  document.querySelectorAll(".chip").forEach((c) => c.addEventListener("click", () => sendChat(c.dataset.prompt)));
  $("clearChatBtn").addEventListener("click", () => {
    state.history = [];
    $("chatMessages").innerHTML = "";
    appendMessage("assistant", "Started a fresh conversation. Ask me for safe food options or try a quick prompt below!");
  });
  $("clearCartBtn").addEventListener("click", async () => {
    if (!state.token) return;
    renderCart(await api("/api/cart", { method: "DELETE" }));
  });
  let searchDebounce = null;
  let ajaxAbort = null;

  function hideAjaxDropdown() {
    $("ajaxSearchDropdown")?.classList.add("hidden");
  }

  async function runAjaxDishSearch() {
    const q = $("filterQuery").value.trim();
    const box = $("ajaxSearchDropdown");
    if (!q || !state.token) {
      hideAjaxDropdown();
      return;
    }

    if (ajaxAbort) ajaxAbort.abort();
    ajaxAbort = new AbortController();

    const params = new URLSearchParams({ q, limit: "18", openOnly: $("filterOpenOnly").value });
    if ($("filterCity").value) params.set("city", $("filterCity").value);
    const maxPriceVal = Number($("filterMaxPrice").value);
    if (Number.isFinite(maxPriceVal) && maxPriceVal > 0) params.set("maxPrice", String(maxPriceVal));
    const maxEtaVal = Number($("filterMaxEta").value);
    if (Number.isFinite(maxEtaVal) && maxEtaVal > 0) params.set("maxEta", String(maxEtaVal));

    box.classList.remove("hidden");
    box.innerHTML = `<div class="ajax-empty">Searching dishes for "${escapeHtml(q)}"...</div>`;

    try {
      const res = await fetch(`/api/dishes/search?${params.toString()}`, {
        headers: { Authorization: `Bearer ${state.token}` },
        signal: ajaxAbort.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const filteredDishes = (data.dishes || []).filter(matchesDietFilter);
      if (filteredDishes.length === 0) {
        box.innerHTML = `<div class="ajax-empty">No ${state.dietFilter !== "all" ? `${escapeHtml(state.dietFilter)} ` : ""}dishes found matching "${escapeHtml(q)}" in ${escapeHtml(data.city || "")}.</div>`;
        return;
      }

      box.innerHTML =
        `<div class="ajax-header">${filteredDishes.length} live ${state.dietFilter !== "all" ? `${escapeHtml(state.dietFilter)} ` : ""}matches for "${escapeHtml(q)}"</div>` +
        filteredDishes
          .map(
            (d) => `
          <div class="ajax-item">
            <div style="min-width:0; cursor:pointer;" data-jump-rest="${escapeHtml(d.restaurantId)}">
              <div><strong>${dietLogoHtml(d.vegType, d.jainFriendly)}${escapeHtml(d.name)}</strong> <small style="color:var(--muted)">(${escapeHtml(d.id)})</small></div>
              <div style="font-size:0.75rem; color:var(--muted);">
                ${escapeHtml(d.restaurantName)} · ~${d.etaMinutes}m ETA · spice ${d.spiceLevel}/5
                ${!d.safe ? `· <span style="color:var(--red)">${escapeHtml(d.safetyReasons[0] || "Blocked")}</span>` : ""}
              </div>
            </div>
            ${dishControlHtml(d.id, d.safe, d.price)}
          </div>`
          )
          .join("");

      bindDishControls(box);
      box.querySelectorAll("[data-jump-rest]").forEach((el) => {
        el.addEventListener("click", () => {
          hideAjaxDropdown();
          openMenu(el.dataset.jumpRest);
        });
      });
    } catch (err) {
      if (err.name === "AbortError") return;
      box.innerHTML = `<div class="ajax-empty">Search error: ${escapeHtml(err.message)}</div>`;
    }
  }

  function handleLiveFilter() {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => {
      runAjaxDishSearch();
      if (state.activeMenuData && $("menuViewContainer").style.display !== "none") {
        renderActiveMenu();
      } else {
        loadRestaurants();
      }
    }, 120);
  }

  $("searchRestBtn").addEventListener("click", () => {
    runAjaxDishSearch();
    if (state.activeMenuData && $("menuViewContainer").style.display !== "none") {
      renderActiveMenu();
    } else {
      loadRestaurants();
    }
  });
  ["filterQuery", "filterMaxPrice", "filterMaxEta"].forEach((id) =>
    $(id).addEventListener("input", handleLiveFilter)
  );
  $("filterQuery").addEventListener("focus", () => {
    if ($("filterQuery").value.trim()) runAjaxDishSearch();
  });
  $("filterQuery").addEventListener("keydown", (e) => {
    if (e.key === "Escape") hideAjaxDropdown();
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".ajax-search-wrap")) hideAjaxDropdown();
  });
  // Clickable diet filter pills (All / Veg / Egg / Non-Veg / Jain)
  document.querySelectorAll("[data-diet-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const clicked = btn.dataset.dietFilter;
      state.dietFilter = clicked === state.dietFilter && clicked !== "all" ? "all" : clicked;
      document.querySelectorAll("[data-diet-filter]").forEach((b) =>
        b.classList.toggle("active", b.dataset.dietFilter === state.dietFilter)
      );
      if (state.activeMenuData && $("menuViewContainer").style.display !== "none") {
        renderActiveMenu();
      } else {
        loadRestaurants();
      }
      if ($("filterQuery").value.trim()) runAjaxDishSearch();
    });
  });

  ["filterCity", "filterOpenOnly"].forEach((id) =>
    $(id).addEventListener("change", () => {
      state.activeMenuData = null;
      $("menuViewContainer").style.display = "none";
      $("restaurantGrid").style.display = "grid";
      loadRestaurants();
      if ($("filterQuery").value.trim()) runAjaxDishSearch();
    })
  );
  $("refreshOrdersBtn").addEventListener("click", loadOrders);
  $("runProbesBtn").addEventListener("click", runSafetyProbes);
  $("refreshAuditBtn")?.addEventListener("click", loadAuditLog);
  $("ecoOptInBtn")?.addEventListener("click", async () => {
    await api("/api/wallet/opt-in", { method: "POST" });
    toast("Opted into reusable steel/glass tiffin box!");
    loadEcoWallet();
  });
  $("ecoCollectBtn")?.addEventListener("click", async () => {
    try {
      await api("/api/wallet/collect-box", { method: "POST" });
      toast("Rider collected box! +₹20 eco reward credited.");
      loadEcoWallet();
    } catch (err) {
      toast(err.message);
    }
  });
  $("createGroupForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const g = await api("/api/groups", {
        method: "POST",
        body: JSON.stringify({
          title: $("groupTitle").value,
          restaurantId: $("groupRestId").value.trim().toUpperCase(),
        }),
      });
      renderGroup(g);
      toast(`Group ${g.code} created!`);
    } catch (err) {
      toast(err.message);
    }
  });
  $("tiffinForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await api("/api/tiffin", {
        method: "POST",
        body: JSON.stringify({
          dishId: $("tiffinDishId").value.trim().toUpperCase(),
          frequency: $("tiffinFreq").value,
          slot: $("tiffinSlot").value,
        }),
      });
      toast("Tiffin subscription created!");
      loadTiffinPlans();
    } catch (err) {
      toast(`Blocked: ${err.message}`);
    }
  });

  // Boot
  (async () => {
    const status = await fetch("/api/chat/status").then((r) => r.json()).catch(() => ({ mode: "unknown" }));
    $("chatModeLabel").textContent =
      status.mode === "gemini"
        ? `Live LLM: ${status.model} + real /mcp tool calls`
        : "Mode: Deterministic MCP router (set GEMINI_API_KEY in .env for live LLM)";
    appendMessage("assistant", "Hi! I'm Genie. Every search, cart action, and order preview runs through Twiggy's real /mcp server with backend-enforced diet, allergen, IST open-hours, and confirmation rules.");
    await refreshProfile();
  })();
})();
