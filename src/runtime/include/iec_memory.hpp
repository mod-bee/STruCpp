// SPDX-License-Identifier: GPL-3.0-only WITH STruCpp-runtime-exception
// Copyright (c) 2025 Autonomy®
// This file is part of the STruC++ Runtime Library and is covered by the
// STruC++ Runtime Library Exception. See COPYING.RUNTIME for details.
/**
 * STruC++ Runtime - IEC Dynamic Memory Allocation
 *
 * CODESYS's __NEW and __DELETE ("Operator: __NEW", "Operator: __DELETE"), on
 * malloc and free:
 * - __NEW constructs what it makes (a block's FB_Init runs) and gives 0 when
 *   there is no memory
 * - __DELETE destroys it as what it was made (FB_Exit runs, also through a
 *   pointer to its base or to BYTE), then sets the pointer to 0; for 0 it does
 *   nothing, and an address __NEW did not give is a fault
 * As in CODESYS, two tasks do not call them at the same time.
 */

#pragma once

#include <cstdlib>
#include <cstddef>
#include <cstdint>
#include <new>
#include "iec_ptr.hpp"

namespace strucpp {

namespace detail {

// before each thing made: how to destroy it, and the one made before it
struct alignas(alignof(std::max_align_t)) DynamicHead {
    DynamicHead* next;
    void (*destroy)(void* at, std::size_t count);
    std::size_t count;
};
inline DynamicHead*& dynamic_heads() noexcept {
    static DynamicHead* first = nullptr;
    return first;
}
template<typename T>
void destroy_all(void* at, std::size_t count) {
    while (count > 0) static_cast<T*>(at)[--count].~T();
}
template<typename T>
T* make(std::size_t count, std::size_t bytes) {
    void* mem = std::malloc(sizeof(DynamicHead) + bytes);
    if (!mem) return nullptr;
    DynamicHead* h = new (mem) DynamicHead{nullptr, &destroy_all<T>, count};
    T* at = reinterpret_cast<T*>(h + 1);
    for (std::size_t i = 0; i < count; ++i) new (static_cast<void*>(&at[i])) T();
    h->next = dynamic_heads();
    dynamic_heads() = h;
    return at;
}
inline void destroy(void* at) {
    for (DynamicHead** p = &dynamic_heads(); *p; p = &(*p)->next)
        if (static_cast<void*>(*p + 1) == at) {
            DynamicHead* h = *p;
            *p = h->next;
            h->destroy(at, h->count);
            std::free(h);
            return;
        }
#if STRUCPP_HAS_EXCEPTIONS
    throw std::runtime_error("__DELETE of an address __NEW did not give");
#else
    iec_runtime_fault(IecFault::NullReference, "__DELETE of an address __NEW did not give");
#endif
}

} // namespace detail

/** __NEW(T) */
template<typename T>
T* iec_new() { return detail::make<T>(1, sizeof(T)); }

/** __NEW(T, count) */
template<typename T, typename N>
T* iec_new_array(N count) {
    const long long n = static_cast<long long>(count);
    if (n <= 0 || static_cast<unsigned long long>(n) > (SIZE_MAX / 2) / sizeof(T)) return nullptr;
    return detail::make<T>(static_cast<std::size_t>(n), static_cast<std::size_t>(n) * sizeof(T));
}

/** `p := __NEW(BYTE, count)` with p a POINTER TO STRING: a string that has the room of S, whatever count is. */
template<typename S, typename N>
S* iec_new_text(N count) { return static_cast<long long>(count) > 0 ? iec_new<S>() : nullptr; }

/** __DELETE(p) */
template<typename T>
void iec_delete(T*& ptr) {
    if (!ptr) return;
    detail::destroy(const_cast<void*>(static_cast<const volatile void*>(ptr)));
    ptr = nullptr;
}
template<typename T>
void iec_delete(IEC_Ptr<T>& ptr) {
    if (!ptr.get_void()) return;
    detail::destroy(ptr.get_void());
    ptr = nullptr;
}

}  // namespace strucpp
